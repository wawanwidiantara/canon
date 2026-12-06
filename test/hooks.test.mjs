import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addAnchors, init, mapProject, newDoc } from "../src/ops.mjs";
import { markSession, projectForCwd, sessionBrief, sessionStartCode, sessionStartMs, shouldBlock, stopReasons } from "../src/context.mjs";
import { loadConfig } from "../src/vault.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sh = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore" });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/a.php"), "v1\n");
  for (const d of [repo, vault]) {
    fs.mkdirSync(d, { recursive: true });
    sh(d, "init", "-q");
    sh(d, "config", "user.email", "t@t");
    sh(d, "config", "user.name", "t");
  }
  init(vault);
  mapProject(vault, "demo", repo);
  const spec = newDoc(vault, { type: "spec", project: "demo", slug: "login" });
  addAnchors(vault, spec.id, ["src/a.php"]);
  for (const d of [repo, vault]) {
    sh(d, "add", "-A");
    sh(d, "commit", "-qm", "init");
  }
  return { vault, repo, spec };
}

function runHook(name, input, vault) {
  return spawnSync("node", [path.join(ROOT, "hooks", name)], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, CANON_VAULT: vault },
  });
}

test("projectForCwd picks longest matching repo", () => {
  const cfg = { projects: { a: { repo: "/x/a" }, b: { repo: "/x/a/sub" } } };
  assert.equal(projectForCwd(cfg, "/x/a/sub/deep"), "b");
  assert.equal(projectForCwd(cfg, "/x/a/other"), "a");
  assert.equal(projectForCwd(cfg, "/y"), null);
});

test("session-start injects brief for a mapped repo, silent for others", () => {
  const { vault, repo } = fixture();
  const r = runHook("session-start.mjs", { cwd: repo }, vault);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(out.hookSpecificOutput.additionalContext, /project "demo"/);
  assert.match(out.hookSpecificOutput.additionalContext, /demo-spec-001-login \[draft\]/);
  const other = runHook("session-start.mjs", { cwd: os.tmpdir() }, vault);
  assert.equal(other.stdout, "");
  assert.equal(other.status, 0);
});

test("stop: clean tree does not block", () => {
  const { vault, repo } = fixture();
  assert.equal(runHook("stop.mjs", { cwd: repo, session_id: "s1" }, vault).stdout, "");
});

test("stop: code changed without doc blocks once, then lets go", () => {
  const { vault, repo } = fixture();
  fs.writeFileSync(path.join(repo, "src/b.php"), "new\n");
  const first = runHook("stop.mjs", { cwd: repo, session_id: "s-block" }, vault);
  const out = JSON.parse(first.stdout);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /no doc changed under projects\/demo/);
  const second = runHook("stop.mjs", { cwd: repo, session_id: "s-block" }, vault);
  assert.equal(second.stdout, "");
});

test("stop: doc changed alongside code does not block on the docs gate", () => {
  const { vault, repo, spec } = fixture();
  fs.writeFileSync(path.join(repo, "src/b.php"), "new\n");
  fs.appendFileSync(spec.file, "\n<!-- touched -->\n");
  assert.deepEqual(stopReasons(vault, "demo").filter((r) => r.includes("no doc changed")), []);
});

test("stop: skip-docs silences the gate for those exact changes only", () => {
  const { vault, repo } = fixture();
  fs.writeFileSync(path.join(repo, "src/b.php"), "new\n");
  execFileSync("node", [path.join(ROOT, "bin/canon.mjs"), "skip-docs"], { cwd: repo, env: { ...process.env, CANON_VAULT: vault } });
  assert.deepEqual(stopReasons(vault, "demo"), []);
  fs.writeFileSync(path.join(repo, "src/c.php"), "more\n");
  assert.equal(stopReasons(vault, "demo").length, 1);
});

test("shouldBlock dedupes identical reasons per session", () => {
  const sid = `t-${Date.now()}`;
  assert.equal(shouldBlock(sid, ["a"]), true);
  assert.equal(shouldBlock(sid, ["a"]), false);
  assert.equal(shouldBlock(sid, ["b"]), true);
  assert.equal(shouldBlock(sid, []), false);
});

test("pre-compact prints notes for mapped repo", () => {
  const { vault, repo } = fixture();
  const r = runHook("pre-compact.mjs", { cwd: repo }, vault);
  assert.match(r.stdout, /Keep in the summary/);
  assert.match(r.stdout, /demo/);
});

test("sessionBrief reports stale anchors", () => {
  const { vault, repo } = fixture();
  // draft specs are not checked for staleness; activate it first
  const specFile = fs.readdirSync(path.join(vault, "projects/demo/02_specs"))[0];
  const p = path.join(vault, "projects/demo/02_specs", specFile);
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace("status: draft", "status: active"));
  fs.writeFileSync(path.join(repo, "src/a.php"), "v2\n");
  assert.match(sessionBrief(vault, "demo"), /Stale from earlier work: 1 spec\(s\): demo-spec-001-login/);
  assert.ok(loadConfig(vault).projects.demo);
});

test("stop: opt-in quality checks block on failure and stay quiet when off", () => {
  const { vault, repo, spec } = fixture();
  fs.writeFileSync(path.join(repo, "src/b.php"), "new\n");
  fs.appendFileSync(spec.file, "\n<!-- touched -->\n"); // satisfy the docs gate
  const cfgPath = path.join(vault, "canon.config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const failing = { cmd: "node", args: ["-e", "console.log('lint exploded');process.exit(1)"], name: "fakelint" };
  cfg.projects.demo.checks = { onStop: false, commands: [failing] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.deepEqual(stopReasons(vault, "demo").filter((r) => r.includes("Quality checks")), []);
  cfg.projects.demo.checks.onStop = true;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const r = stopReasons(vault, "demo").find((x) => x.includes("Quality checks"));
  assert.match(r, /FAIL fakelint/);
  assert.match(r, /lint exploded/);
});

test("stop: docs edited this session count even after a mid-session sync cleaned the vault", () => {
  const { vault, repo, spec } = fixture();
  fs.writeFileSync(path.join(repo, "src/b.php"), "new\n"); // code changed
  const since = Date.now() - 60000; // session started a minute ago
  // without a session marker the vault looks clean, so the gate blocks
  assert.equal(stopReasons(vault, "demo").filter((r) => r.includes("no doc changed")).length, 1);
  // the spec was edited after the session began, then committed by `canon sync`
  const future = new Date(Date.now() + 5000);
  fs.appendFileSync(spec.file, "\n<!-- edited -->\n");
  fs.utimesSync(spec.file, future, future);
  sh(vault, "add", "-A");
  sh(vault, "commit", "-qm", "sync");
  assert.deepEqual(stopReasons(vault, "demo", { since }).filter((r) => r.includes("no doc changed")), []);
  // docs untouched since a later start: gate fires again
  assert.equal(stopReasons(vault, "demo", { since: Date.now() + 60000 }).filter((r) => r.includes("no doc changed")).length, 1);
});

test("hooks survive a broken vault without failing the session", () => {
  const { repo } = fixture();
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  fs.writeFileSync(path.join(bad, "canon.config.json"), "{ not json");
  for (const h of ["session-start.mjs", "stop.mjs", "pre-compact.mjs", "pre-tool-use.mjs", "session-end.mjs"]) {
    const r = runHook(h, { cwd: repo, tool_name: "Bash", tool_input: { command: "ls" } }, bad);
    assert.equal(r.status, 0, `${h}: ${r.stderr}`);
  }
});

test("stop: changes already in the repo when the session began do not trigger the docs gate", () => {
  const { vault, repo } = fixture();
  fs.writeFileSync(path.join(repo, "src/a.php"), "edited before the session\n");
  markSession(vault, "demo", `s-${Date.now()}`);
  const opts = () => ({ since: sessionStartMs(vault, "demo"), baseCode: sessionStartCode(vault, "demo") });
  assert.deepEqual(stopReasons(vault, "demo", opts()), []);
  fs.writeFileSync(path.join(repo, "src/b.php"), "written during the session\n");
  assert.equal(stopReasons(vault, "demo", opts()).filter((r) => r.includes("no doc changed")).length, 1);
});
