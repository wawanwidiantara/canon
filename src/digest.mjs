// Turns a Claude Code session transcript (JSONL) into a small digest, with no
// LLM. The retro skill reads digests instead of raw transcripts, which are huge.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scrubDeep } from "./scrub.mjs";

const CORRECTION_RE =
  /^(no\b|nope|wrong|stop\b|don'?t|dont|not\b|that'?s not|actually|why (did|do|are|is)|undo|revert|i said|i told|you (forgot|missed|should|didn'?t|did not))|\b(wrong|incorrect|not what i|that is not|you forgot|again\?)\b/i;

// The harness inserts this as a user turn when a long session is compacted; it is not the user speaking.
const COMPACTION_SUMMARY_RE = /^This session is being continued from a previous conversation/;

// A blocking Stop hook comes back as a user turn; it is the harness speaking, not the user.
const HOOK_FEEDBACK_RE = /^Stop hook feedback:/;

// Bumped when the digest rules change. A stored digest below it was built with older rules.
export const DIGEST_VERSION = 2;
export const isOldDigest = (d) => (d?.v ?? 1) < DIGEST_VERSION;

// Old digests hold harness text among their corrections. Drop it whenever digests are read.
const harnessText = (c) => /^Stop hook/.test(c) || COMPACTION_SUMMARY_RE.test(c);

// Words that mark a repeat or frustration. A ranking aid for the report, never a verdict.
const FRUSTRATION_RE = /\b(already|again|we have|we already|i said|i told|fuck\w*|shit\w*|damn|wtf|stupid)\b/i;

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

const resultText = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b === "string" ? b : b?.text ?? "")).join("\n") : "";

const BIG_RESULT = 20000;

export function buildDigest(jsonl) {
  const d = {
    v: DIGEST_VERSION,
    session_id: null,
    title: null,
    cwd: null,
    branch: null,
    started: null,
    ended: null,
    human_turns: 0,
    hook_blocks: 0, // Stop hook feedback turns
    compactions: 0, // context-compaction summaries
    tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    tools: {},
    edited: [],
    corrections: [],
    errors: [],
    repeated_reads: [],
    big_results: [],
    used: { skills: {}, agents: {} }, // how many times each skill and subagent type ran
  };
  const usageById = new Map();
  const uses = new Map(); // tool_use id -> { name, input }
  const reads = new Map();
  const edited = new Set();

  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    d.session_id ??= o.sessionId ?? null;
    d.cwd ??= o.cwd ?? null;
    d.branch ??= o.gitBranch ?? null;
    if (o.timestamp) {
      d.started ??= o.timestamp;
      d.ended = o.timestamp;
    }
    if (o.type === "ai-title" && o.aiTitle) d.title = o.aiTitle;

    if (o.type === "assistant" && o.message) {
      const m = o.message;
      if (m.id && m.usage) {
        const u = usageById.get(m.id) ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
        u.input = Math.max(u.input, m.usage.input_tokens ?? 0);
        u.output = Math.max(u.output, m.usage.output_tokens ?? 0);
        u.cache_read = Math.max(u.cache_read, m.usage.cache_read_input_tokens ?? 0);
        u.cache_write = Math.max(u.cache_write, m.usage.cache_creation_input_tokens ?? 0);
        usageById.set(m.id, u);
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type !== "tool_use") continue;
        uses.set(b.id, { name: b.name, input: b.input ?? {} });
        d.tools[b.name] = (d.tools[b.name] ?? 0) + 1;
        if (b.name === "Skill" && b.input?.skill) d.used.skills[b.input.skill] = (d.used.skills[b.input.skill] ?? 0) + 1;
        if ((b.name === "Agent" || b.name === "Task") && b.input?.subagent_type) d.used.agents[b.input.subagent_type] = (d.used.agents[b.input.subagent_type] ?? 0) + 1;
        const fp = b.input?.file_path;
        if (b.name === "Read" && fp) reads.set(fp, (reads.get(fp) ?? 0) + 1);
        if ((b.name === "Edit" || b.name === "Write" || b.name === "MultiEdit") && fp) edited.add(fp);
      }
    }

    if (o.type === "user" && o.message) {
      const c = o.message.content;
      if (typeof c === "string") {
        if (o.origin?.kind === "human" || o.origin === undefined) {
          const text = c.trim();
          if (HOOK_FEEDBACK_RE.test(text)) d.hook_blocks++;
          else if (COMPACTION_SUMMARY_RE.test(text)) d.compactions++;
          else if (text && !text.startsWith("<") && !text.startsWith("[")) {
            d.human_turns++;
            // Pasted material is not the user correcting the agent, even when it contains "wrong".
            if (!text.includes("<pasted_content") && (CORRECTION_RE.test(text) || FRUSTRATION_RE.test(text))) d.corrections.push(clip(text, 600));
          }
        }
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type !== "tool_result") continue;
          const use = uses.get(b.tool_use_id);
          const text = resultText(b.content);
          if (text.length > BIG_RESULT) d.big_results.push({ tool: use?.name ?? "?", chars: text.length });
          if (b.is_error) {
            const what = use?.name === "Bash" ? use.input.command : use?.input?.file_path ?? use?.input?.url ?? use?.input?.pattern ?? use?.input?.query ?? "";
            d.errors.push({ tool: use?.name ?? "?", what: clip(what, 100), message: clip(text.split("\n").find((l) => l.trim()) ?? "", 140) });
          }
        }
      }
    }
  }

  for (const u of usageById.values()) {
    d.tokens.input += u.input;
    d.tokens.output += u.output;
    d.tokens.cache_read += u.cache_read;
    d.tokens.cache_write += u.cache_write;
  }
  d.edited = [...edited];
  d.repeated_reads = [...reads].filter(([, n]) => n > 2).map(([file, n]) => ({ file, reads: n })).sort((a, b) => b.reads - a.reads);
  return d;
}

// Digests stay on this device unless sync.digests is on, then they live in the
// vault proper (digests/<project>) and travel with it.
export function digestDir(vault, project, tracked = trackedDigests(vault)) {
  return tracked ? path.join(vault, "digests", project) : path.join(vault, ".canon", "digests", project);
}

function trackedDigests(vault) {
  try {
    return JSON.parse(fs.readFileSync(path.join(vault, "canon.config.json"), "utf8")).sync?.digests === true;
  } catch {
    return false;
  }
}

export function saveDigest(vault, project, digest, existing = null) {
  const dir = digestDir(vault, project);
  fs.mkdirSync(dir, { recursive: true });
  const file = existing ?? path.join(dir, `${digest.session_id ?? Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(scrubDeep(digest), null, 1) + "\n");
  return file;
}

// The stored file of a session's digest, in either digest folder, or null.
export function digestFile(vault, project, sessionId) {
  for (const dir of [digestDir(vault, project, false), digestDir(vault, project, true)]) {
    const f = path.join(dir, `${sessionId}.json`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

export function loadDigests(vault, project, since = null) {
  const seen = new Set();
  const all = [];
  for (const dir of [digestDir(vault, project, false), digestDir(vault, project, true)]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json") || seen.has(f)) continue;
      seen.add(f);
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      d.corrections = (d.corrections ?? []).filter((c) => !harnessText(c));
      all.push(d);
    }
  }
  return all
    .filter((d) => !since || (d.ended ?? "") > since)
    .sort((a, b) => (a.started ?? "").localeCompare(b.started ?? ""));
}

const markerFile = (vault, project) => path.join(digestDir(vault, project, false), ".last-retro");

export function lastRetro(vault, project) {
  const f = markerFile(vault, project);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim() : null;
}

export function markRetroDone(vault, project) {
  fs.mkdirSync(digestDir(vault, project, false), { recursive: true });
  fs.writeFileSync(markerFile(vault, project), new Date().toISOString() + "\n");
}

const tally = (items, keyFn) => {
  const m = new Map();
  for (const it of items) m.set(keyFn(it), (m.get(keyFn(it)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
};

export function errorKind(e) {
  const m = `${e.message ?? ""}`;
  if (/no such tool/i.test(m)) return "wrong tool name";
  if (/permission|denied|not allowed|auto mode/i.test(m)) return "permission denied";
  if (/invalid|unexpected|missing required|inputvalidation|must be/i.test(m)) return "wrong arguments";
  return e.tool === "Bash" ? "command failed" : "other";
}

// Sessions whose repo git-ignores the project instruction file: a note put there
// stays on one device. Silent when the directory is gone or is not a repo.
export function ignoredSteering(digests) {
  const hit = new Set();
  for (const cwd of new Set(digests.map((d) => d.cwd).filter(Boolean))) {
    try {
      execFileSync("git", ["-C", cwd, "check-ignore", "-q", ".claude/CLAUDE.md"], { stdio: "ignore" });
      hit.add(cwd);
    } catch {}
  }
  return [...hit];
}

// Compact text for the retro skill: what to look at, not what to conclude.
export function retroReport(digests, { max = 6000 } = {}) {
  if (!digests.length) return "No new session digests since the last retro.";
  const sum = (f) => digests.reduce((n, d) => n + f(d), 0);
  const L = [];
  L.push(`Sessions: ${digests.length}; human turns: ${sum((d) => d.human_turns)}`);
  L.push(
    `Tokens (all sessions): output ${sum((d) => d.tokens.output)}, fresh input ${sum((d) => d.tokens.input) + sum((d) => d.tokens.cache_write)}, cache read ${sum((d) => d.tokens.cache_read)}`,
  );
  for (const d of digests) {
    L.push(`- ${(d.started ?? "").slice(0, 10)} ${String(d.session_id).slice(0, 8)} "${clip(d.title ?? "", 60)}": ${d.human_turns} turns, out ${d.tokens.output}, ${d.errors.length} tool error(s), ${d.corrections.length} correction(s)`);
  }
  // Digests written before these counters existed have no such fields.
  const hooks = sum((d) => d.hook_blocks ?? 0);
  const compactions = sum((d) => d.compactions ?? 0);
  if (hooks || compactions) L.push(`Not corrections: ${hooks} Stop hook block(s), ${compactions} context compaction(s).`);
  // Frustrated or repeated corrections first: they are the strongest signal.
  const corrections = digests.flatMap((d) => d.corrections);
  const ranked = [...corrections.filter((c) => FRUSTRATION_RE.test(c)), ...corrections.filter((c) => !FRUSTRATION_RE.test(c))];
  if (ranked.length) {
    L.push("", "User corrections (candidate mistakes the agent made; repeats and frustration first):");
    for (const c of ranked.slice(0, 15)) L.push(`- ${c}`);
  }
  const errors = digests.flatMap((d) => d.errors);
  const kinds = tally(errors, errorKind);
  if (kinds.length) {
    L.push("", `Tool errors by kind: ${kinds.map(([k, n]) => `${k} ${n}`).join(", ")}`);
    L.push("Most repeated (count, tool, what, message):");
    for (const [k, n] of tally(errors, (e) => `${e.tool}: ${e.what} -> ${e.message}`).slice(0, 12)) L.push(`- ${n}x ${k}`);
  }
  for (const cwd of ignoredSteering(digests)) L.push("", `Warning: ${cwd} git-ignores .claude/CLAUDE.md. A steering note there never reaches other devices or CI; route the fix to a tracked file.`);
  const reads = tally(digests.flatMap((d) => d.repeated_reads.map((r) => ({ file: r.file }))), (r) => r.file).slice(0, 8);
  if (reads.length) {
    L.push("", "Files re-read 3+ times in a session (navigation problem?):");
    for (const [f, n] of reads) L.push(`- ${f} (in ${n} session(s))`);
  }
  const big = tally(digests.flatMap((d) => d.big_results), (r) => r.tool).slice(0, 5);
  if (big.length) {
    L.push("", `Tool results over ${BIG_RESULT} chars (tool economy):`);
    for (const [t, n] of big) L.push(`- ${t}: ${n}`);
  }
  // Digests written before `used` existed have no such field.
  for (const [title, key] of [["Skills used", "skills"], ["Subagents used", "agents"]]) {
    const total = new Map();
    for (const d of digests) for (const [k, n] of Object.entries(d.used?.[key] ?? {})) total.set(k, (total.get(k) ?? 0) + n);
    if (total.size) {
      L.push("", `${title} (name count, across these sessions):`);
      for (const [k, n] of [...total].sort((a, b) => b[1] - a[1])) L.push(`- ${k} ${n}`);
    }
  }
  const text = L.join("\n");
  return text.length > max ? text.slice(0, max) + "\n… (truncated)" : text;
}

// ISO week label like "2026-W45" for a timestamp.
export function weekOf(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "unknown";
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const week = Math.ceil(((t - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// Where the tokens went: per week, plus the costliest sessions.
export function usageReport(digests, { top = 5 } = {}) {
  if (!digests.length) return "No session digests yet. They are written when a session ends in a mapped repo.";
  const weeks = new Map();
  for (const d of digests) {
    const w = weekOf(d.started);
    const x = weeks.get(w) ?? { sessions: 0, turns: 0, out: 0, fresh: 0, read: 0, errors: 0 };
    x.sessions++;
    x.turns += d.human_turns;
    x.out += d.tokens.output;
    x.fresh += d.tokens.input + d.tokens.cache_write;
    x.read += d.tokens.cache_read;
    x.errors += d.errors.length;
    weeks.set(w, x);
  }
  const n = (v) => Number(v).toLocaleString("en-US");
  const L = ["week       sessions  turns  output   fresh-in  cache-read  errors"];
  for (const [w, x] of [...weeks].sort()) L.push(`${w.padEnd(10)} ${String(x.sessions).padStart(8)}  ${String(x.turns).padStart(5)}  ${n(x.out).padStart(7)}  ${n(x.fresh).padStart(8)}  ${n(x.read).padStart(10)}  ${String(x.errors).padStart(6)}`);
  const costly = [...digests].sort((a, b) => b.tokens.output + b.tokens.input + b.tokens.cache_write - (a.tokens.output + a.tokens.input + a.tokens.cache_write)).slice(0, top);
  L.push("", `Costliest sessions (output + fresh input):`);
  for (const d of costly) L.push(`- ${(d.started ?? "").slice(0, 10)} ${String(d.session_id).slice(0, 8)} ${n(d.tokens.output + d.tokens.input + d.tokens.cache_write)} tokens, ${d.human_turns} turns: ${clip(d.title ?? "", 60)}`);
  const tools = new Map();
  for (const d of digests) for (const [k, v] of Object.entries(d.tools)) tools.set(k, (tools.get(k) ?? 0) + v);
  L.push("", `Most used tools: ${[...tools].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  L.push("Note: cache-read tokens are re-reading the conversation each turn; they are the cheapest kind, but a long session makes every turn re-read more.");
  return L.join("\n");
}
