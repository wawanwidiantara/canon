// Logic behind the Claude Code hooks. Kept pure/testable; hooks/*.mjs are thin wrappers.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { behaviorCounts, formatCounts, parseBehaviors } from "./markdown.mjs";
import { UNFINISHED } from "./schema.mjs";
import { validate } from "./validate.mjs";
import { deviceVault, listDocs, loadConfig, loadLocal, lockVault, saveLocal } from "./vault.mjs";
import { gitTop, normalizeRemote, originOf } from "./remote.mjs";
import { pullIfDue, readSyncProblem, syncSettings, vaultState } from "./sync.mjs";
import { lastRetro, loadDigests } from "./digest.mjs";
import { describeProblems, hashFile, parseAnchor, repoFor, worktreeOf } from "./anchors.mjs";
import { formatGate, loadGate, runGate } from "./gates.mjs";
import { canonical, configDir, isWithin, toPosix } from "./platform.mjs";
import { inspect as cgInspect } from "./codegraph.mjs";
import { formatResults, planChecks, runChecks } from "./check.mjs";
import { changedFiles } from "./mutation.mjs";
import { findStale } from "./ops.mjs";
import { governingDocs } from "./index.mjs";

// Vault location: $CANON_VAULT, else the path stored in <config dir>/vault
// (~/.config/canon on Linux and macOS, %APPDATA%\canon on Windows).
export function resolveVault() {
  if (process.env.CANON_VAULT) return path.resolve(process.env.CANON_VAULT);
  return deviceVault();
}

// Project whose mapped repo contains cwd (longest match wins), else null.
export function projectForCwd(config, cwd) {
  let best = null;
  for (const [slug, p] of Object.entries(config.projects ?? {})) {
    if (!p.repo) continue; // known by remote only, not mapped on this device
    const repo = canonical(p.repo);
    if (isWithin(repo, canonical(cwd)) && (!best || repo.length > best.len)) {
      best = { slug, len: repo.length };
    }
  }
  if (best) return best.slug;
  // Not under a mapped path: a linked worktree of a mapped repo still belongs to it.
  for (const [slug, p] of Object.entries(config.projects ?? {})) {
    if (p.repo && worktreeOf(p.repo, cwd)) return slug;
  }
  return null;
}

// Which project is this directory in? Path first; otherwise by git remote, which
// is how a repo is recognized on a device where it was never mapped by hand.
// A second clone of an already-mapped repo is left alone rather than guessed at.
export function resolveProject(vault, cwd) {
  const config = loadConfig(vault);
  const byPath = projectForCwd(config, cwd);
  if (byPath) return byPath;
  const top = gitTop(cwd);
  const remote = top && normalizeRemote(originOf(top));
  if (!remote) return null;
  const slug = Object.entries(config.projects ?? {}).find(([, p]) => p.remote && (p.remote === remote || normalizeRemote(p.remote) === remote))?.[0];
  if (!slug) return null;
  const current = config.projects[slug].repo;
  if (current && fs.existsSync(current)) return null;
  lockVault(vault, "config", () => {
    const local = loadLocal(vault);
    local.projects ??= {};
    local.projects[slug] = { ...local.projects[slug], repo: canonical(top) };
    saveLocal(vault, local);
  });
  return slug;
}

const inProject = (d, project) => d.data?.project === project;

// Unfinished specs and their open behaviors.
export function openWork(vault, project) {
  const out = [];
  for (const d of listDocs(vault)) {
    if (d.data?.type !== "spec" || !inProject(d, project)) continue;
    if (!UNFINISHED.includes(d.data.status)) continue;
    const { items } = parseBehaviors(d.body);
    const counts = behaviorCounts(items);
    out.push({
      id: d.data.id,
      status: d.data.status,
      done: counts.done,
      total: items.length,
      byHand: counts.doneByHand,
      counts,
      open: items.filter((b) => b.state !== "done").map((b) => `${b.id} [${b.state}] ${b.text}`),
    });
  }
  return out;
}

export function projectFindings(vault, project) {
  return validate(vault).filter((f) => f.startsWith(`projects${path.sep}${project}${path.sep}`) || f.startsWith(`projects/${project}/`));
}

export function staleFor(vault, project) {
  // A project with no repo on this device cannot be checked, so it reports nothing here.
  return findStale(vault, project)
    .filter((s) => !s.problems.some((p) => p.kind === "no-repo-mapped"))
    .map(({ id, problems }) => ({ id, problems }));
}

// Where each stale spec's problem files stand now: id -> { path: current hash, or "missing" }.
// Taken at session start, it tells later which stale specs this session made worse.
export function staleSnapshot(vault, project) {
  const repo = repoFor(loadConfig(vault), project);
  const out = {};
  if (!repo) return out;
  for (const s of staleFor(vault, project)) {
    out[s.id] = {};
    for (const p of s.problems) {
      const a = parseAnchor(p.anchor);
      if (!a) continue;
      const abs = path.join(repo, a.path);
      out[s.id][a.path] = fs.existsSync(abs) ? hashFile(abs) : "missing";
    }
  }
  return out;
}

// A stale spec is this session's work when one of its problem files differs from the session-start
// snapshot, or it was not stale then. With no snapshot every stale spec counts, as before.
export function touchedThisSession(vault, project, stale, base) {
  if (!base) return stale;
  const now = staleSnapshot(vault, project);
  return stale.filter((s) => !base[s.id] || Object.entries(now[s.id] ?? {}).some(([f, h]) => base[s.id][f] !== h));
}

// Corrections since the last retro that make one worth running.
const RETRO_DUE_CORRECTIONS = 3;

export function sessionBrief(vault, project, { pull = null } = {}) {
  const work = openWork(vault, project);
  const findings = projectFindings(vault, project);
  const stale = staleFor(vault, project);
  const lines = [
    `Canon: project "${project}", vault ${vault}.`,
    `Find existing docs with \`canon query <words>\` and read one section with \`canon show <id> --section <Name>\` instead of opening whole files. Create docs only with \`canon new <type> ${project} <slug>\`, then fill the sections. Never hand-write frontmatter. Track behaviors with \`canon task\`, record code a spec governs with \`canon anchor\`, check with \`canon validate\` and \`canon stale\`.`,
  ];
  const repo = repoFor(loadConfig(vault), project);
  if (repo) {
    const cg = cgInspect(repo);
    if (cg.index && cg.wired.length) lines.push("Code graph is available: for \"how does X work\" or \"where is X used\" questions, call `codegraph_explore` before grepping.");
    if (loadConfig(vault).projects?.[project]?.quicksilver === true) lines.push("Quicksilver is allowed in this project for bulk fuzzy triage, never for decisions. Run it only as `canon qs <filter|classify|rank|find|ask> ...`: direct calls are blocked, and `canon qs` refuses secrets files, paths outside the repo and unlisted API hosts.");
  }
  lines.push("Skills: the `flow` skill says which skill to use for each situation. Load it when starting non-trivial work.");
  const agents = Object.entries(loadConfig(vault).agents ?? {}).filter(([, v]) => v === true).map(([k]) => k);
  if (agents.length) lines.push(`Opt-in subagents enabled: ${agents.map((a) => `canon:${a}`).join(", ")}. Use them only where a skill says to.`);
  const digests = loadDigests(vault, project, lastRetro(vault, project));
  const corrections = digests.reduce((n, d) => n + d.corrections.length, 0);
  if (corrections >= RETRO_DUE_CORRECTIONS) lines.push(`Retro is due: ${digests.length} sessions, ${corrections} corrections since the last retro. Suggest running the \`retro\` skill when the current task is done; do not run it unasked.`);
  if (pull && !pull.ok && pull.skipped) lines.push(`Vault sync: ${pull.skipped}.`);
  const problem = readSyncProblem(vault);
  if (problem) lines.push(`Vault sync did not finish at the end of the last session (${problem}). Your changes are committed locally; fix it, then run \`canon sync\`.`);
  const vs = vaultState(vault);
  if (vs.git && vs.hasRemote && vs.ahead > 0) lines.push(`Vault has ${vs.ahead} commit(s) not pushed; \`canon sync\` publishes them.`);
  if (work.length) {
    lines.push("Open specs:");
    for (const w of work) {
      lines.push(`- ${w.id} [${w.status}] ${formatCounts(w.counts)}`);
    }
    lines.push("Read a spec's open behaviors with `canon show <id> --section Behaviors`.");
  } else lines.push("No open specs.");
  if (stale.length) {
    const names = stale.slice(0, 3).map((s) => s.id).join(", ");
    const more = stale.length > 3 ? ` and ${stale.length - 3} more` : "";
    lines.push(`Stale from earlier work: ${stale.length} spec(s): ${names}${more}. See \`canon stale --diff\`, review, then \`canon verify <id>...\`. The Stop hook only stops for specs whose code this session changes.`);
  }
  if (findings.length) lines.push(`Doc validation: ${findings.length} finding(s). Run \`canon validate\`.`);
  return lines.join("\n");
}

export function compactNotes(vault, project) {
  const work = openWork(vault, project);
  const lines = [
    `Keep in the summary: the project slug "${project}" and vault path ${vault}; the active spec id(s) and which behaviors are open; files changed so far; failing tests and their errors; decisions made in this session that are not yet in a spec or ADR.`,
  ];
  for (const w of work) lines.push(`Open: ${w.id} ${w.done}/${w.total} done${w.open.length ? "; open " + w.open.map((o) => o.split(" ")[0]).join(", ") : ""}.`);
  return lines.join("\n");
}

function git(repo, args) {
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

// Fingerprint of uncommitted changes; null if not a git repo.
export function gitState(repo, paths = []) {
  const status = git(repo, ["status", "--porcelain", ...(paths.length ? ["--", ...paths] : [])]);
  if (status === null) return null;
  if (!status.trim()) return "";
  const diff = git(repo, ["diff", "HEAD", ...(paths.length ? ["--", ...paths] : [])]) ?? "";
  return crypto.createHash("sha256").update(status + diff).digest("hex").slice(0, 16);
}

const tmpFile = (kind, key) =>
  path.join(os.tmpdir(), `canon-${kind}-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 12)}`);

// Session start marker, so "did docs change this session" does not depend on git
// state (a mid-session `canon sync` commits the docs and would hide the edit).
// It also records the repo's uncommitted-change fingerprint, so changes that were
// already there when the session began do not count as this session's work.
// Kept per repo; an unchanged session id (compaction, resume) keeps the first time.
export function markSession(vault, project, sessionId) {
  const repo = repoFor(loadConfig(vault), project);
  if (!repo) return;
  const f = tmpFile("session", repo);
  try {
    if (JSON.parse(fs.readFileSync(f, "utf8")).id === (sessionId ?? "none")) return;
  } catch {
    // first session for this repo
  }
  fs.writeFileSync(f, JSON.stringify({ id: sessionId ?? "none", ms: Date.now(), code: gitState(repo), stale: staleSnapshot(vault, project) }));
}

function sessionMarker(vault, project) {
  const repo = repoFor(loadConfig(vault), project);
  try {
    return JSON.parse(fs.readFileSync(tmpFile("session", repo), "utf8"));
  } catch {
    return {};
  }
}

export const sessionStartMs = (vault, project) => sessionMarker(vault, project).ms ?? null;
export const sessionStartCode = (vault, project) => sessionMarker(vault, project).code ?? null;
export const sessionStartStale = (vault, project) => sessionMarker(vault, project).stale ?? null;

export function docsTouchedSince(vault, project, ms) {
  const root = path.join(vault, "projects", project);
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return false;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (walk(p)) return true;
      } else if (e.name.endsWith(".md") && fs.statSync(p).mtimeMs > ms) return true;
    }
    return false;
  };
  return walk(root);
}

// "No doc needed for the current changes": ties the skip to the exact diff.
export function writeSkip(repo) {
  const state = gitState(repo);
  if (!state) throw new Error("no uncommitted changes to skip");
  fs.writeFileSync(tmpFile("skip", repo), state);
}

function skipped(repo, state) {
  const f = tmpFile("skip", repo);
  return fs.existsSync(f) && fs.readFileSync(f, "utf8") === state;
}

// True when another herdr terminal is working inside the repo or one of its linked worktrees: its edits
// are mid-flight, so stale specs, a changed-code notice and the fast gate would describe half-made code.
// Any trouble running or reading `hc` means no workers, so the stop behaves as without herdr.
export function workersBusy(repo, { ownTerminal = process.env.HC_TERMINAL_ID } = {}) {
  try {
    const out = execFileSync("hc", ["ls", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    const terminals = JSON.parse(out)?.terminals;
    if (!Array.isArray(terminals)) return false;
    const trees = new Set([canonical(repo)]);
    try {
      for (const l of execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")) {
        if (l.startsWith("worktree ")) trees.add(canonical(l.slice(9).trim()));
      }
    } catch {}
    return terminals.some((t) => t?.status === "working" && t.address !== ownTerminal && typeof t.cwd === "string" && [...trees].some((r) => isWithin(r, canonical(t.cwd))));
  } catch {
    return false;
  }
}

// Why the turn should not end yet, or [] if fine.
export function stopReasons(vault, project, { since = null, baseCode = null, baseStale = null } = {}) {
  const reasons = [];
  const findings = projectFindings(vault, project);
  if (findings.length) reasons.push(`canon validate found ${findings.length} problem(s):\n${findings.slice(0, 8).map((f) => `- ${f}`).join("\n")}`);
  // Looked up at most once, and only when a reason that depends on the code is about to be added.
  let paused = null;
  const busy = () => {
    if (paused === null) {
      const r = repoFor(loadConfig(vault), project);
      paused = loadConfig(vault).projects?.[project]?.stop?.waitForWorkers !== false && !!r && workersBusy(r);
    }
    return paused;
  };
  const touched = touchedThisSession(vault, project, staleFor(vault, project), baseStale);
  if (touched.length && busy()) touched.length = 0;
  for (const s of touched) {
    reasons.push(`${s.id} is stale (${describeProblems(s.problems)}). Update the doc to match the code, then run \`canon verify ${s.id}\`.`);
  }
  if (touched.length > 1) reasons.push(`To confirm every spec above once it matches the code: \`canon verify ${touched.map((s) => s.id).join(" ")}\`.`);
  const repo = repoFor(loadConfig(vault), project);
  const code = repo ? gitState(repo) : null;
  const docs = gitState(vault, [path.join("projects", project)]);
  const docsEdited = since != null ? docsTouchedSince(vault, project, since) : null;
  const docsChanged = (docs !== null && docs !== "") || docsEdited === true;
  const known = docs !== null || docsEdited !== null;
  if (code && code !== baseCode && known && !docsChanged && !skipped(repo, code) && !busy()) {
    reasons.push(
      `Code changed in ${repo} but no doc changed under projects/${project}. Update or create the spec (\`canon new spec ${project} <slug>\`, \`canon task\`, \`canon anchor\`). If these changes need no doc, run \`canon skip-docs\` in the repo.`,
    );
  }
  // Opt-in fast quality checks (projects.<slug>.checks.onStop = true).
  const checks = loadConfig(vault).projects?.[project]?.checks;
  if (checks?.onStop && repo && code) {
    const plans = planChecks(repo, changedFiles(repo), { override: checks, fast: true });
    const failed = runChecks(repo, plans).filter((r) => !r.ok);
    if (failed.length) reasons.push(`Quality checks failed on the changed files. Fix them:\n${formatResults(failed)}`);
  }
  // The repo's own gate (canon.gate.json): its fast commands must pass before the turn ends.
  if (repo && code && code !== baseCode && gateKey(repo, code) !== lastGateKey(repo) && loadConfig(vault).projects?.[project]?.gate?.onStop !== false && !busy()) {
    try {
      const gate = loadGate(repo);
      if (gate?.fast.length) {
        saveGateKey(repo, gateKey(repo, code));
        const results = runGate(repo, "fast", { budgetMs: 90000 });
        if (results.some((r) => !r.ok)) reasons.push(`The fast gate failed. Fix it, then run \`canon gate fast\`:\n${formatGate("fast", results)}`);
      }
    } catch (e) {
      reasons.push(e.message);
    }
  }
  return reasons;
}

// The code fingerprint the fast gate last ran on, so an unchanged turn does not run it again.
// The key includes the gate file itself, so editing the gate reruns it on unchanged code.
const gateKey = (repo, code) => {
  const f = path.join(repo, "canon.gate.json");
  return `${code}:${fs.existsSync(f) ? crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 12) : ""}`;
};
const lastGateKey = (repo) => {
  try {
    return fs.readFileSync(tmpFile("gate", repo), "utf8");
  } catch {
    return null;
  }
};
const saveGateKey = (repo, key) => fs.writeFileSync(tmpFile("gate", repo), key);

// Block each distinct reason set once per session; a repeat means the model
// disagrees or cannot fix it, so let the turn end instead of looping.
export function shouldBlock(sessionId, reasons) {
  if (!reasons.length) return false;
  const f = tmpFile("stop", sessionId || "none");
  const sig = crypto.createHash("sha256").update(reasons.join("\n")).digest("hex");
  const seen = fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n") : [];
  if (seen.includes(sig)) return false;
  fs.appendFileSync(f, sig + "\n");
  return true;
}

// One line naming the active docs that anchor `file`, or null. These are the docs the Stop
// hook would report stale once the file changes, so keep this set in step with findStale.
const GOVERNING_CAP = 5;
export function governingLine(vault, project, cwd, file) {
  if (!file) return null;
  const repo = repoFor(loadConfig(vault), project, cwd);
  if (!repo) return null;
  const root = canonical(repo);
  const target = canonical(path.resolve(cwd, file));
  if (!isWithin(root, target)) return null;
  const rel = toPosix(path.relative(root, target));
  const ids = governingDocs(vault, rel)
    .filter((d) => d.project === project && d.status === "active")
    .map((d) => d.id);
  if (!ids.length) return null;
  const shown = ids.slice(0, GOVERNING_CAP).join(", ");
  const more = ids.length > GOVERNING_CAP ? ` and ${ids.length - GOVERNING_CAP} more` : "";
  return `These docs anchor ${rel}: ${shown}${more}. They go stale unless their text is updated in this change; \`canon verify <id>\` confirms each.`;
}
