import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shouldBlock, stopReasons } from "../src/context.mjs";
import { addAnchors, init, mapProject, newDoc } from "../src/ops.mjs";
import { loadConfig, saveConfig } from "../src/vault.mjs";
import { activeSpecText } from "./helpers.mjs";

const real = (p) => fs.realpathSync.native(p);

function fixture() {
  const root = real(fs.mkdtempSync(path.join(os.tmpdir(), "canon-")));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "a@b");
  git("config", "user.name", "a");
  fs.writeFileSync(path.join(repo, "src/f1.js"), "v1\n");
  fs.writeFileSync(path.join(repo, "canon.gate.json"), JSON.stringify({ fast: [{ name: "lint", cmd: process.execPath, args: ["-e", "console.error('bad style');process.exit(1)"] }] }));
  git("add", ".");
  git("commit", "-qm", "init");
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const spec = newDoc(vault, { type: "spec", project: "demo", slug: "s1" });
  fs.writeFileSync(spec.file, activeSpecText(fs.readFileSync(spec.file, "utf8")));
  addAnchors(vault, spec.id, ["src/f1.js"]);
  fs.writeFileSync(path.join(repo, "src/f1.js"), "v2\n"); // changes the anchored file: stale, code changed, gate runs
  return { root, vault, repo, spec, git };
}

// Puts a fake `hc` first on PATH for the body of fn. `out` is what `hc ls --json` prints, or a shell
// body; null means no hc at all.
function withHc(root, out, fn) {
  const dir = path.join(root, `bin-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir);
  if (out !== null) {
    const file = path.join(dir, "out.txt");
    fs.writeFileSync(file, typeof out === "string" ? out : JSON.stringify({ terminals: out }));
    fs.writeFileSync(path.join(dir, "hc"), `#!/bin/sh\ncat "${file}"\n`, { mode: 0o755 });
  }
  const saved = process.env.PATH;
  process.env.PATH = out === null ? `${dir}:/usr/bin:/bin` : `${dir}:${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}
const term = (cwd, status = "working", address = "t9") => ({ address, agent: "claude-code", cwd, state: "live", status });
const stop = (f) => stopReasons(f.vault, "demo", { since: Date.now() + 60000, baseCode: "other" });
const kinds = (reasons) => ({
  stale: reasons.some((r) => /is stale/.test(r)),
  nodoc: reasons.some((r) => /no doc changed/.test(r)),
  gate: reasons.some((r) => /fast gate failed/.test(r)),
});

test("busy workers silence the stale, no-doc and gate reasons", () => {
  const f = fixture();
  assert.deepEqual(kinds(withHc(f.root, [], () => stop(f))), { stale: true, nodoc: true, gate: true });
  const f2 = fixture();
  assert.deepEqual(kinds(withHc(f2.root, [term(f2.repo)], () => stop(f2))), { stale: false, nodoc: false, gate: false });
});

test("doc validation still blocks while workers run", () => {
  const f = fixture();
  newDoc(f.vault, { type: "spec", project: "demo", slug: "broken" });
  const broken = fs.readFileSync(path.join(f.vault, "projects/demo/02_specs", fs.readdirSync(path.join(f.vault, "projects/demo/02_specs")).find((n) => /broken/.test(n))), "utf8");
  const file = path.join(f.vault, "projects/demo/02_specs", fs.readdirSync(path.join(f.vault, "projects/demo/02_specs")).find((n) => /broken/.test(n)));
  fs.writeFileSync(file, broken.replace("status: draft", "status: active"));
  const reasons = withHc(f.root, [term(f.repo)], () => stop(f));
  assert.ok(reasons.some((r) => /canon validate found/.test(r)), JSON.stringify(reasons));
  assert.equal(kinds(reasons).stale, false);
});

test("only the working state counts", () => {
  for (const status of ["done", "idle", "waiting"]) {
    const f = fixture();
    assert.equal(kinds(withHc(f.root, [term(f.repo, status)], () => stop(f))).stale, true, status);
  }
});

test("own terminal and other repos are ignored, a worktree counts", () => {
  const f = fixture();
  process.env.HC_TERMINAL_ID = "t9";
  try {
    assert.equal(kinds(withHc(f.root, [term(f.repo, "working", "t9")], () => stop(f))).stale, true, "own terminal");
  } finally {
    delete process.env.HC_TERMINAL_ID;
  }
  const other = path.join(f.root, "other");
  fs.mkdirSync(other);
  assert.equal(kinds(withHc(f.root, [term(other)], () => stop(f))).stale, true, "another folder");
  assert.equal(kinds(withHc(f.root, [term(path.join(f.repo, "src"))], () => stop(f))).stale, false, "a subfolder of the repo");
  const wt = path.join(f.root, "wt");
  f.git("worktree", "add", "-q", "-b", "feat", wt);
  assert.equal(kinds(withHc(f.root, [term(wt)], () => stop(f))).stale, false, "a linked worktree");
});

test("findings withheld while busy are reported at the next quiet stop", () => {
  const f = fixture();
  const busy = withHc(f.root, [term(f.repo)], () => stop(f));
  assert.equal(shouldBlock("sess-w", busy), false);
  const quiet = withHc(f.root, [], () => stop(f));
  assert.equal(shouldBlock("sess-w", quiet), true);
  assert.equal(kinds(quiet).gate, true, "the gate was not marked as run while busy");
});

test("a missing or broken hc leaves the stop unchanged", () => {
  const f = fixture();
  assert.equal(kinds(withHc(f.root, null, () => stop(f))).stale, true, "no hc");
  assert.equal(kinds(withHc(f.root, "not json at all", () => stop(f))).stale, true, "garbage output");
  assert.equal(kinds(withHc(f.root, '{"terminals": 5}', () => stop(f))).stale, true, "wrong shape");
});

test("the project setting turns the pause off", () => {
  const f = fixture();
  const config = loadConfig(f.vault);
  config.projects.demo.stop = { waitForWorkers: false };
  saveConfig(f.vault, config);
  assert.equal(kinds(withHc(f.root, [term(f.repo)], () => stop(f))).stale, true);
});
