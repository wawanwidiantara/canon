import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sessionBrief } from "../src/context.mjs";
import { behaviorCounts, parseBehaviors } from "../src/markdown.mjs";
import { confirmBehavior, init, mapProject, newDoc, noteSpec, setTask, verifySpec } from "../src/ops.mjs";
import { validate } from "../src/validate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
const read = (f) => fs.readFileSync(f, "utf8");

function specWith(behaviors = "- [ ] B1: the screen shows the total.\n- [ ] B2: the other thing.", { status = "active" } = {}) {
  const vault = tmp();
  const repo = tmp();
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  fs.mkdirSync(path.join(repo, "test"));
  fs.writeFileSync(path.join(repo, "test", "a.test.mjs"), "");
  const s = newDoc(vault, { type: "spec", project: "demo", slug: "x" });
  let t = read(s.file).replace(/## Behaviors\n\n<!--[\s\S]*?-->/, `## Behaviors\n\n${behaviors}`);
  t = t.replace(/## Goal\n\n<!--[\s\S]*?-->/, "## Goal\n\nA goal.").replace(/## Implementation Decisions\n\n<!--[\s\S]*?-->/, "## Implementation Decisions\n\nFirst decision.");
  t = t.replace(/## Testing Decisions\n\n<!--[\s\S]*?-->/, "## Testing Decisions\n\nSeam.").replace(/## Non-goals\n\n<!--[\s\S]*?-->/, "## Non-goals\n\nNone.");
  fs.writeFileSync(s.file, t.replace("status: draft", `status: ${status}`));
  return { vault, repo, id: s.id, file: s.file };
}

test("B1: note appends one bullet to the section and returns the section", () => {
  const { vault, id, file } = specWith();
  const out = noteSpec(vault, id, "Implementation Decisions", "The mail queue retries three times.");
  assert.match(out, /- The mail queue retries three times\./);
  noteSpec(vault, id, "Implementation Decisions", "A second line.");
  const sec = read(file).split("## Implementation Decisions")[1].split("## Testing Decisions")[0];
  assert.match(sec, /First decision\.\n- The mail queue retries three times\.\n- A second line\./);
  assert.deepEqual(validate(vault).filter((f) => f.includes("spec-001")), []);
  const cli = spawnSync("node", [path.join(ROOT, "bin/canon.mjs"), "note", id, "--section", "Testing Decisions", "From the command line."], { encoding: "utf8", env: { ...process.env, CANON_VAULT: vault } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(read(file), /- From the command line\./);
});

test("B2: note writes nothing and reports the findings when the text would break validation", () => {
  const { vault, id, file } = specWith();
  const before = read(file);
  assert.throws(() => noteSpec(vault, id, "Implementation Decisions", "Edit app/Services/Login.php to retry."), /file path/);
  assert.equal(read(file), before);
});

test("B3: note accepts only the two decision sections", () => {
  const { vault, id, file } = specWith();
  const before = read(file);
  for (const s of ["Goal", "Behaviors", "Non-goals", "Nope"]) assert.throws(() => noteSpec(vault, id, s, "x"), /Implementation Decisions.*Testing Decisions/s);
  assert.equal(read(file), before);
});

test("B4: verify refuses a spec with validation findings and lists them", () => {
  const { vault, id, file } = specWith();
  verifySpec(vault, id);
  fs.writeFileSync(file, read(file).replace("First decision.", "First decision in app/Services/Login.php."));
  assert.throws(() => verifySpec(vault, id), /file path/);
});

test("B5: counts read per state, with doing items that have no test, and the brief shows them", () => {
  const body = ["- [x] B1: a (test: test/a.test.mjs::t)", "- [~] B2: b", "- [~] B3: c (test: test/a.test.mjs::t)", "- [ ] B4: d", "- [ ] B5: e (by hand)"].join("\n");
  const { vault, file } = specWith(body);
  const c = behaviorCounts(parseBehaviors(read(file)).items);
  assert.deepEqual(c, { done: 1, doneByHand: 0, doing: 2, doingNoTest: 1, todo: 1, awaiting: 1 });
  assert.match(sessionBrief(vault, "demo"), /1 done, 2 doing \(1 without a test\), 1 todo, 1 awaiting you/);
});

test("B6: a by hand behavior is awaiting you, outside the done total, and confirming it drops the marker", () => {
  const { vault, id, file } = specWith("- [ ] B1: look at the page (by hand)\n- [ ] B2: other");
  const items = parseBehaviors(read(file)).items;
  assert.equal(items[0].byHand, true);
  assert.equal(items[0].text, "look at the page");
  assert.equal(items[1].byHand, false);
  confirmBehavior(vault, id, "B1");
  assert.doesNotMatch(read(file), /\(by hand\)/);
  assert.match(read(file), /- \[x\] B1: look at the page \(manual: \d{4}-\d{2}-\d{2}\)/);
});

test("B7: validate accepts the by hand marker and rejects a done behavior that still carries it", () => {
  const { vault, file } = specWith("- [ ] B1: look (by hand)\n- [ ] B2: other");
  assert.deepEqual(validate(vault).filter((f) => /bad behavior|by hand/.test(f)), []);
  fs.writeFileSync(file, read(file).replace("- [ ] B1: look (by hand)", "- [x] B1: look (by hand)"));
  assert.ok(validate(vault).some((f) => /B1/.test(f) && /by hand/.test(f)));
  assert.ok(setTask);
});
