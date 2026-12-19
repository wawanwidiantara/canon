import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { markSession, sessionBrief, sessionStartStale, stopReasons } from "../src/context.mjs";
import { addAnchors, init, mapProject, newDoc } from "../src/ops.mjs";
import { activeSpecText } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fixture(n = 1) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const specs = [];
  for (let i = 1; i <= n; i++) {
    fs.writeFileSync(path.join(repo, `src/f${i}.php`), "v1\n");
    const spec = newDoc(vault, { type: "spec", project: "demo", slug: `s${i}` });
    fs.writeFileSync(spec.file, activeSpecText(fs.readFileSync(spec.file, "utf8")));
    addAnchors(vault, spec.id, [`src/f${i}.php`]);
    specs.push(spec);
  }
  return { vault, repo, specs };
}
const stale = (reasons, id) => reasons.some((r) => r.startsWith(`${id} is stale`));

test("a stale spec stops the turn only when its file changed after session start, shell edits included", () => {
  const { vault, repo, specs } = fixture(2);
  fs.writeFileSync(path.join(repo, "src/f1.php"), "old drift\n"); // stale before the session
  markSession(vault, "demo", "s1");
  const base = sessionStartStale(vault, "demo");
  assert.ok(base[specs[0].id], "the snapshot lists the already stale spec");
  assert.ok(!stale(stopReasons(vault, "demo", { baseStale: base }), specs[0].id), "older stale spec does not stop");
  fs.appendFileSync(path.join(repo, "src/f1.php"), "this session\n"); // a shell-style append
  assert.ok(stale(stopReasons(vault, "demo", { baseStale: base }), specs[0].id), "changed again in this session stops");
  fs.writeFileSync(path.join(repo, "src/f2.php"), "new drift\n");
  assert.ok(stale(stopReasons(vault, "demo", { baseStale: base }), specs[1].id), "newly stale spec stops");
  assert.ok(stale(stopReasons(vault, "demo"), specs[0].id), "with no snapshot every stale spec stops, as before");
});

test("the session brief gives one line for stale specs, naming up to three", () => {
  const { vault, repo, specs } = fixture(5);
  assert.doesNotMatch(sessionBrief(vault, "demo"), /Stale from earlier work/);
  for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(repo, `src/f${i}.php`), "v2\n");
  const lines = sessionBrief(vault, "demo").split("\n").filter((l) => l.startsWith("Stale from earlier work"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /5 spec\(s\)/);
  assert.match(lines[0], /and 2 more/);
  assert.ok(lines[0].includes(specs[0].id));
});

test("several stale specs end with one verify command; verify takes many ids", () => {
  const { vault, repo, specs } = fixture(2);
  for (let i = 1; i <= 2; i++) fs.writeFileSync(path.join(repo, `src/f${i}.php`), "v2\n");
  const reasons = stopReasons(vault, "demo");
  assert.ok(reasons.some((r) => r.includes(`canon verify ${specs[0].id} ${specs[1].id}`)));
  const r = spawnSync(process.execPath, [path.join(ROOT, "bin/canon.mjs"), "verify", specs[0].id, specs[1].id], { encoding: "utf8", env: { ...process.env, CANON_VAULT: vault } });
  assert.match(r.stdout, new RegExp(`verified ${specs[0].id}`));
  assert.match(r.stdout, new RegExp(`verified ${specs[1].id}`));
});

test("the flow Build step lists changes no behavior asks for and asks before removing", () => {
  const flow = fs.readFileSync(path.join(ROOT, "skills/flow/SKILL.md"), "utf8");
  assert.match(flow, /no behavior asks for/);
  assert.match(flow, /keep or drop each one/);
});
