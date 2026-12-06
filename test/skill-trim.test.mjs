import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const skill = (n) => read(`skills/${n}/SKILL.md`);

test("the correct skill is gone and nothing names it", () => {
  assert.ok(!fs.existsSync(path.join(ROOT, "skills/correct")));
  const files = execFileSync("git", ["-C", ROOT, "ls-files", "skills", "docs", "README.md", "hooks", "src"], { encoding: "utf8" }).trim().split("\n");
  for (const f of files) assert.doesNotMatch(read(f), /`correct`/, `${f} still names correct`);
});

test("retro covers both evidence sources with one ladder", () => {
  const t = skill("retro");
  assert.match(t, /session digests?/i);
  assert.match(t, /commits?, reverts?/i);
  assert.equal((t.match(/^## .*(ladder|Route each fix)/gim) ?? []).length, 1);
  assert.match(t, /failing on a real past mistake/i);
});

test("vault points to flow for the close-out steps", () => {
  const t = skill("vault");
  assert.doesNotMatch(t, /^## When code changes/m);
  assert.match(t, /`flow`/);
});

test("grilling points to domain-model for the ADR test", () => {
  assert.match(skill("grilling"), /`domain-model`/);
});

test("architecture edits: untangle shapes the fix and reuses audits; flow guards structural fixes", async () => {
  const fs = await import("node:fs");
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const u = read("skills/untangle/SKILL.md");
  assert.match(u, /two or three candidate interfaces/);
  assert.match(u, /instead of writing a second one/);
  const f = read("skills/flow/SKILL.md");
  assert.match(f, /before and after, with no test edits/);
  assert.match(f, /Designing a new module or boundary/);
  assert.match(f, /A refactor with no behavior change/);
});

test("skill credits refresh, design vocabulary and writing rules", () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
  assert.match(read("skills/handoff/SKILL.md"), /date and time/);
  assert.match(read("skills/handoff/SKILL.md"), /may have moved on/);
  assert.match(read("skills/domain-model/SKILL.md"), /BoundedContext/);
  const u = read("skills/untangle/SKILL.md");
  for (const t of ["Module", "Interface", "Depth", "Seam", "Adapter", "Leverage", "Locality"]) assert.match(u, new RegExp(`\\*\\*${t}\\*\\*`));
  assert.match(read("skills/domain-model/SKILL.md"), /design terms in `untangle`/);
  assert.match(read("CONTRIBUTING.md"), /Writing a skill/);
  for (const n of fs.readdirSync(path.join(ROOT, "skills"))) {
    const m = /^description:\s*(.+)$/m.exec(read(`skills/${n}/SKILL.md`));
    assert.ok(m, `${n} has a description`);
    assert.ok(m[1].length <= 300, `${n} description is ${m[1].length} characters`);
    assert.match(m[1], /\buse\b/i, `${n} description says when to use it`);
  }
});
