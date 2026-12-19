import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "../src/frontmatter.mjs";
import { approve, init, linkDoc, mapProject, newDoc } from "../src/ops.mjs";
import { validate } from "../src/validate.mjs";
import { activeSpecText } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin/canon.mjs");
const read = (f) => fs.readFileSync(f, "utf8");
const cli = (vault, cwd, args) => spawnSync("node", [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, CANON_VAULT: vault } });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "design"), { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "design/list.png"), "x");
  fs.writeFileSync(path.join(repo, "design/untracked.png"), "x");
  git("add", "design/list.png");
  git("commit", "-qm", "i");
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const spec = newDoc(vault, { type: "spec", project: "demo", slug: "screen" });
  fs.writeFileSync(spec.file, activeSpecText(read(spec.file)).replace("status: active", "status: draft"));
  return { root, vault, repo, spec };
}
const fm = (file) => parse(read(file)).data;
const findings = (vault) => validate(vault).filter((f) => /prototype|\bui\b/i.test(f));

test("B1: validate accepts a prototypes list of URLs and repo paths with notes, also with commas in them", () => {
  const { vault, spec } = fixture();
  const t = read(spec.file).replace("depends_on: []", 'depends_on: []\nprototypes: ["https://claude.ai/artifact/AbC123?a=1,2 Claude artifact, approved 2026-12-07", "design/list.png"]');
  fs.writeFileSync(spec.file, t);
  assert.deepEqual(findings(vault), []);
  assert.deepEqual(fm(spec.file).prototypes, ["https://claude.ai/artifact/AbC123?a=1,2 Claude artifact, approved 2026-12-07", "design/list.png"]);
});

test("B2: validate rejects free text, absolute, tilde and parent paths", () => {
  const { vault, spec } = fixture();
  for (const bad of ["see the prototype", "/home/me/x.png", "~/x.png", "../x.png", "design/../../x.png", "capex"]) {
    fs.writeFileSync(spec.file, read(spec.file).replace(/\nprototypes: .*/, "").replace("depends_on: []", `depends_on: []\nprototypes: [${JSON.stringify(bad)}]`));
    assert.ok(findings(vault).length >= 1, `should reject: ${bad}`);
  }
});

test("B3: link adds a prototype with a note, skips a duplicate, and works from the command line", () => {
  const { vault, repo, spec } = fixture();
  linkDoc(vault, spec.id, "prototype", "https://www.figma.com/file/abc", "Figma, approved");
  linkDoc(vault, spec.id, "prototype", "https://www.figma.com/file/abc", "again");
  assert.deepEqual(fm(spec.file).prototypes, ["https://www.figma.com/file/abc Figma, approved"]);
  const r = cli(vault, repo, ["link", spec.id, "prototype", "design/list.png", "--note", "list screen"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fm(spec.file).prototypes, ["https://www.figma.com/file/abc Figma, approved", "design/list.png list screen"]);
  assert.deepEqual(findings(vault), []);
});

test("B4: link refuses a repo path git does not track, and a path with no mapped repo", () => {
  const { vault, spec } = fixture();
  assert.throws(() => linkDoc(vault, spec.id, "prototype", "design/untracked.png"), /commit/);
  assert.throws(() => linkDoc(vault, spec.id, "prototype", "design/missing.png"), /commit|track/);
  assert.throws(() => linkDoc(vault, spec.id, "prototype", "/abs/x.png"), /repo|absolute/);
  assert.equal(fm(spec.file).prototypes, undefined);
});

test("B5: ui true is allowed on a spec only, and new spec --ui writes it", () => {
  const { vault, repo, spec } = fixture();
  const r = cli(vault, repo, ["new", "spec", "demo", "uiscreen", "--ui"]);
  assert.equal(r.status, 0, r.stderr);
  const made = r.stdout.trim().split("\n")[0];
  assert.equal(fm(made).ui, "true");
  const adr = newDoc(vault, { type: "adr", project: "demo", slug: "x" });
  fs.writeFileSync(adr.file, read(adr.file).replace("depends_on: []", "depends_on: []\nui: true"));
  assert.ok(findings(vault).some((f) => /ui/.test(f) && /adr-001/.test(f)));
  assert.ok(spec);
});

test("B6: approve refuses a ui spec with neither field, naming both fixes; a draft and a non-ui spec are unaffected", () => {
  const { vault, spec } = fixture();
  assert.deepEqual(findings(vault), [], "a draft ui spec is fine");
  fs.writeFileSync(spec.file, read(spec.file).replace("depends_on: []", "depends_on: []\nui: true"));
  assert.deepEqual(findings(vault), []);
  assert.throws(() => approve(vault, spec.id), (e) => /prototypes/.test(e.message) && /no_prototype/.test(e.message));
  assert.match(read(spec.file), /status: draft/);
  const plain = newDoc(vault, { type: "spec", project: "demo", slug: "plain" });
  fs.writeFileSync(plain.file, activeSpecText(read(plain.file)).replace("status: active", "status: draft"));
  approve(vault, plain.id);
  linkDoc(vault, spec.id, "prototype", "https://x.example/p");
  approve(vault, spec.id);
  assert.match(read(spec.file), /status: active/);
});

test("B7: link none writes no_prototype and approve accepts it", () => {
  const { vault, spec } = fixture();
  fs.writeFileSync(spec.file, read(spec.file).replace("depends_on: []", "depends_on: []\nui: true"));
  assert.throws(() => linkDoc(vault, spec.id, "none", ""), /reason/);
  linkDoc(vault, spec.id, "none", "follows the Opex screens");
  assert.equal(fm(spec.file).no_prototype, "follows the Opex screens");
  approve(vault, spec.id);
  assert.match(read(spec.file), /status: active/);
});

test("B8: show prints the links first and marks a repo path missing on this device", () => {
  const { vault, repo, spec } = fixture();
  linkDoc(vault, spec.id, "prototype", "https://x.example/p", "tool X");
  linkDoc(vault, spec.id, "prototype", "design/list.png");
  const out = cli(vault, repo, ["show", spec.id]).stdout;
  assert.ok(out.indexOf("https://x.example/p") < out.indexOf("# "), out.slice(0, 300));
  assert.match(out, /design\/list\.png(?!.*not on this device)/);
  fs.rmSync(path.join(repo, "design/list.png"));
  const gone = cli(vault, repo, ["show", spec.id]).stdout;
  assert.match(gone, /design\/list\.png.*not on this device/);
});

test("B9: query --prototypes lists the mapped project's links, --all and --project widen", () => {
  const { root, vault, repo, spec } = fixture();
  linkDoc(vault, spec.id, "prototype", "https://x.example/p", "tool X");
  const repo2 = path.join(root, "repo2");
  fs.mkdirSync(repo2);
  mapProject(vault, "other", repo2);
  const o = newDoc(vault, { type: "spec", project: "other", slug: "s" });
  fs.writeFileSync(o.file, read(o.file).replace("depends_on: []", 'depends_on: []\nprototypes: ["https://y.example/q"]'));
  const own = cli(vault, repo, ["query", "--prototypes"]).stdout;
  assert.ok(own.includes("https://x.example/p") && !own.includes("https://y.example/q"), own);
  const all = cli(vault, repo, ["query", "--prototypes", "--all"]).stdout;
  assert.ok(all.includes("https://x.example/p") && all.includes("https://y.example/q"), all);
  const pick = cli(vault, repo, ["query", "--prototypes", "--project", "other"]).stdout;
  assert.ok(pick.includes("https://y.example/q") && !pick.includes("https://x.example/p"), pick);
});
