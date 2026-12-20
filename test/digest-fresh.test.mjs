import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildDigest, DIGEST_VERSION, isOldDigest, loadDigests, saveDigest } from "../src/digest.mjs";
import { refreshDigests, transcriptDirs } from "../src/refresh.mjs";
import { sessionBrief } from "../src/context.mjs";
import { init, mapProject } from "../src/ops.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const line = (sid, o) => JSON.stringify({ sessionId: sid, cwd: "/r", ...o });
const human = (sid, t, ts) => line(sid, { type: "user", timestamp: ts, origin: { kind: "human" }, message: { role: "user", content: t } });
const session = (sid, ...turns) => turns.map((t, i) => human(sid, t, `2026-12-1${i}T10:00:00Z`)).join("\n") + "\n";
const encode = (p) => p.replace(/[^A-Za-z0-9]/g, "-");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  const claude = path.join(root, "claude-projects");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: repo });
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const put = (dirFor, sid, text) => {
    const d = path.join(claude, encode(dirFor));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${sid}.jsonl`), text);
  };
  const env = { ...process.env, CANON_VAULT: vault, CANON_CLAUDE_PROJECTS: claude };
  return { root, vault, repo, claude, put, env };
}
const oldDigest = (sid, corrections) => ({ session_id: sid, title: null, cwd: "/r", started: "2026-11-01T10:00:00Z", ended: "2026-11-01T11:00:00Z", human_turns: 3, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, tools: {}, edited: [], corrections, errors: [], repeated_reads: [], big_results: [], used: { skills: {}, agents: {} } });

test("digests carry a format version and older ones are old", () => {
  const d = buildDigest(session("s1", "hello"));
  assert.equal(d.v, DIGEST_VERSION);
  assert.ok(DIGEST_VERSION >= 2);
  assert.equal(isOldDigest(oldDigest("x", [])), true);
  assert.equal(isOldDigest(d), false);
});

test("retro rebuilds new and old digests from transcripts before it reports", () => {
  const f = fixture();
  saveDigest(f.vault, "demo", oldDigest("a", ["Stop hook feedback: internship-spec-008 is stale", "no, wrong file"]));
  f.put(f.repo, "a", session("a", "start", "no, wrong file"));
  f.put(f.repo, "b", session("b", "other work", "again? i said use the other one"));
  const r = spawnSync("node", [path.join(ROOT, "bin/canon.mjs"), "retro"], { cwd: f.repo, env: f.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Sessions: 2/);
  assert.doesNotMatch(r.stdout, /Stop hook feedback: internship/);
  assert.match(r.stdout, /i said use the other one/);
  const a = loadDigests(f.vault, "demo").find((d) => d.session_id === "a");
  assert.equal(a.v, DIGEST_VERSION);
});

test("session start rebuilds within its time cap and skips its own transcript", () => {
  const f = fixture();
  f.put(f.repo, "own", session("own", "no, wrong", "no, wrong again"));
  f.put(f.repo, "s1", session("s1", "a", "no, not that"));
  f.put(f.repo, "s2", session("s2", "b"));
  fs.mkdirSync(path.join(f.claude, encode(f.repo), "broken.jsonl")); // unreadable as a transcript
  const capped = refreshDigests(f.vault, "demo", { budgetMs: 0, claudeRoot: f.claude });
  assert.equal(capped.rebuilt, 0);
  assert.ok(capped.remaining >= 2);
  const r = spawnSync("node", [path.join(ROOT, "hooks/session-start.mjs")], { input: JSON.stringify({ cwd: f.repo, session_id: "own" }), env: f.env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const ids = loadDigests(f.vault, "demo").map((d) => d.session_id).sort();
  assert.deepEqual(ids, ["s1", "s2"]);
});

test("old digests without a transcript drop hook and compaction text from corrections", () => {
  const f = fixture();
  saveDigest(f.vault, "demo", oldDigest("gone", ["Stop hook feedback: spec is stale", "This session is being continued from a previous conversation that ran out", "no, wrong file"]));
  assert.deepEqual(loadDigests(f.vault, "demo")[0].corrections, ["no, wrong file"]);
});

test("the nudge counts only real corrections", () => {
  const f = fixture();
  saveDigest(f.vault, "demo", oldDigest("n1", ["Stop hook feedback: a", "Stop hook feedback: b", "Stop hook feedback: c", "Stop hook feedback: d", "no, wrong"]));
  assert.doesNotMatch(sessionBrief(f.vault, "demo"), /Retro is due/);
  saveDigest(f.vault, "demo", oldDigest("n2", ["no, one", "no, two"]));
  assert.match(sessionBrief(f.vault, "demo"), /Retro is due: 2 sessions, 3 corrections/);
});

test("transcripts are found for the repo and its worktrees only", () => {
  const f = fixture();
  const wt = path.join(f.root, "wt");
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat", wt], { cwd: f.repo });
  const other = path.join(f.root, "other");
  fs.mkdirSync(other);
  f.put(f.repo, "m", session("m", "main work"));
  f.put(wt, "w", session("w", "worktree work"));
  f.put(other, "o", session("o", "other repo"));
  const dirs = transcriptDirs(f.vault, "demo", f.claude).map((d) => path.basename(d)).sort();
  assert.deepEqual(dirs, [encode(f.repo), encode(wt)].sort());
  refreshDigests(f.vault, "demo", { claudeRoot: f.claude });
  assert.deepEqual(loadDigests(f.vault, "demo").map((d) => d.session_id).sort(), ["m", "w"]);
  saveDigest(f.vault, "demo", oldDigest("kept", ["no, x"])); // no transcript folder: used as stored
  assert.ok(loadDigests(f.vault, "demo").some((d) => d.session_id === "kept"));
});
