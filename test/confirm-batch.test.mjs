import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ratificationPrompt } from "../src/gate.mjs";
import { parseBehaviors } from "../src/markdown.mjs";
import { confirmBehavior, init, mapProject, newDoc, setTask } from "../src/ops.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin/canon.mjs");

function specWith() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(repo, "test/a.test.mjs"), "");
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const s = newDoc(vault, { type: "spec", project: "demo", slug: "x" });
  fs.writeFileSync(s.file, fs.readFileSync(s.file, "utf8").replace(/## Behaviors\n\n<!--[\s\S]*?-->/, "## Behaviors\n\n- [ ] B1: one.\n- [ ] B2: two.\n- [ ] B3: three."));
  return { vault, repo, id: s.id, file: s.file };
}
const state = (file, b) => parseBehaviors(fs.readFileSync(file, "utf8")).items.find((i) => i.id === b);

test("confirm takes several behaviors and confirms none when one is wrong", () => {
  const { vault, repo, id, file } = specWith();
  setTask(vault, id, "B3", "done", "test/a.test.mjs::t");
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => confirmBehavior(vault, id, ["B1", "B9", "B3"]), (e) => /B9.*not found/.test(e.message) && /B3.*already links a test/.test(e.message));
  assert.equal(fs.readFileSync(file, "utf8"), before.replace(/\n$/, "") + (before.endsWith("\n") ? "\n" : ""));
  confirmBehavior(vault, id, ["B1", "B2"]);
  assert.equal(state(file, "B1").state, "done");
  assert.equal(state(file, "B2").state, "done");
  const r = spawnSync("node", [BIN, "confirm", id, "B1", "B2"], { cwd: repo, env: { ...process.env, CANON_VAULT: vault }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("one prompt covers a batch confirm", () => {
  const cmd = "canon confirm spec-a B1 B2 && canon confirm spec-b B7";
  assert.match(ratificationPrompt({}, "demo", cmd), /checked this behavior by hand/);
});
