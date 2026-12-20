import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { addAnchors, init, mapProject, newDoc, setTask } from "../src/ops.mjs";
import { activeSpecText } from "./helpers.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/canon.mjs");

function fixture(testName = "the name") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"));
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  fs.writeFileSync(path.join(repo, "test/a.test.mjs"), `test("${testName}", () => {});\n`);
  fs.writeFileSync(path.join(repo, "src/a.js"), "v1\n");
  const spec = newDoc(vault, { type: "spec", project: "demo", slug: "s" });
  fs.writeFileSync(spec.file, activeSpecText(fs.readFileSync(spec.file, "utf8")));
  addAnchors(vault, spec.id, ["src/a.js"]);
  setTask(vault, spec.id, "B1", "done", "test/a.test.mjs::the name");
  return { vault, repo, spec };
}
const canon = (vault, cwd, ...args) => spawnSync("node", [BIN, ...args], { cwd, env: { ...process.env, CANON_VAULT: vault }, encoding: "utf8" });

test("verify --check writes nothing", () => {
  const { vault, repo, spec } = fixture();
  fs.writeFileSync(path.join(repo, "src/a.js"), "drift\n"); // stale: verify would re-hash it
  const before = fs.readFileSync(spec.file, "utf8");
  const r = canon(vault, repo, "verify", "--check");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(spec.file, "utf8"), before);
});

test("verify --check fails on missing files, missing names and findings", () => {
  const { vault, repo, spec } = fixture("another name");
  let r = canon(vault, repo, "verify", "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /B1: the name "the name" does not appear in test\/a\.test\.mjs/);
  r = canon(vault, repo, "verify", "--check", spec.id);
  assert.equal(r.status, 1);
  fs.rmSync(path.join(repo, "test/a.test.mjs"));
  r = canon(vault, repo, "verify", "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /B1: test file test\/a\.test\.mjs does not exist/);
  fs.writeFileSync(spec.file, fs.readFileSync(spec.file, "utf8").replace("## Goal\n\nx", "## Goal\n\n"));
  r = canon(vault, repo, "verify", "--check");
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /Goal|empty|finding/i);
});

test("verify --check exits 0 and says so when nothing is wrong", () => {
  const { vault, repo } = fixture();
  const r = canon(vault, repo, "verify", "--check");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no problems/);
});

test("verify --strict refuses a name mismatch and writes nothing", () => {
  const { vault, repo, spec } = fixture("another name");
  const before = fs.readFileSync(spec.file, "utf8");
  const r = canon(vault, repo, "verify", "--strict", spec.id);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /does not appear/);
  assert.equal(fs.readFileSync(spec.file, "utf8"), before);
  assert.equal(canon(vault, repo, "verify", "--strict", spec.id).status, 1);
  const ok = fixture();
  assert.equal(canon(ok.vault, ok.repo, "verify", "--strict", ok.spec.id).status, 0);
});

test("plain verify still warns and exits 0 on a name mismatch", () => {
  const { vault, repo, spec } = fixture("another name");
  const r = canon(vault, repo, "verify", spec.id);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /warning: .*does not appear/);
});
