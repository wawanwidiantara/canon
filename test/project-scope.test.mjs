import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markSession, sessionBrief, stopReasons } from "../src/context.mjs";
import { addAnchors, init, mapProject, newDoc } from "../src/ops.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin/canon.mjs");

// Two projects whose repos share the path src/shared.php, both specs active and both stale.
function twoProjects() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  init(vault, { git: false });
  const specs = {};
  const repos = {};
  for (const slug of ["alpha", "beta"]) {
    const repo = path.join(root, slug);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src/shared.php"), "v1\n");
    mapProject(vault, slug, repo);
    const spec = newDoc(vault, { type: "spec", project: slug, slug: "s" });
    fs.writeFileSync(spec.file, fs.readFileSync(spec.file, "utf8").replace("status: draft", "status: active"));
    addAnchors(vault, spec.id, ["src/shared.php"]);
    fs.writeFileSync(path.join(repo, "src/shared.php"), "v2\n");
    specs[slug] = spec;
    repos[slug] = repo;
  }
  return { root, vault, specs, repos };
}

const run = (vault, cwd, args) => spawnSync("node", [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, CANON_VAULT: vault } });

test("B1: stale lists the mapped project only, --all lists every project", () => {
  const { vault, specs, repos } = twoProjects();
  const own = run(vault, repos.alpha, ["stale"]).stdout;
  assert.ok(own.includes(specs.alpha.id) && !own.includes(specs.beta.id), own);
  const all = run(vault, repos.alpha, ["stale", "--all"]).stdout;
  assert.ok(all.includes(specs.alpha.id) && all.includes(specs.beta.id), all);
});

test("B2: --governs returns the mapped project's spec only, --all returns both", () => {
  const { vault, specs, repos } = twoProjects();
  const own = run(vault, repos.alpha, ["query", "--governs", "src/shared.php"]).stdout;
  assert.ok(own.includes(specs.alpha.id) && !own.includes(specs.beta.id), own);
  const all = run(vault, repos.alpha, ["query", "--governs", "src/shared.php", "--all"]).stdout;
  assert.ok(all.includes(specs.alpha.id) && all.includes(specs.beta.id), all);
});

test("B3: outside a mapped repo both commands list every project", () => {
  const { root, vault, specs } = twoProjects();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "canon-out-"));
  const stale = run(vault, outside, ["stale"]).stdout;
  assert.ok(stale.includes(specs.alpha.id) && stale.includes(specs.beta.id), stale);
  const gov = run(vault, outside, ["query", "--governs", "src/shared.php"]).stdout;
  assert.ok(gov.includes(specs.alpha.id) && gov.includes(specs.beta.id), gov);
  assert.ok(root);
});

test("B4: no command prints the SQLite warning, other warnings still print", () => {
  const { vault, repos } = twoProjects();
  for (const args of [["validate"], ["new", "spec", "alpha", "zz"], ["query", "x"], ["status"]]) {
    const r = run(vault, repos.alpha, args);
    assert.doesNotMatch(r.stderr, /SQLite/, `${args[0]}: ${r.stderr}`);
  }
  const quiet = path.join(ROOT, "src/quiet.mjs");
  const probe = `import ${JSON.stringify(quiet)}; process.emitWarning("keep me", "OtherWarning");`;
  const r = spawnSync("node", ["--input-type=module", "-e", probe], { encoding: "utf8" });
  assert.match(r.stderr, /keep me/);
});

test("B5: the brief gives one count line per unfinished spec and no behavior text", () => {
  const { vault, specs } = twoProjects();
  const file = specs.alpha.file;
  const many = Array.from({ length: 30 }, (_, i) => `- [ ] B${i + 1}: behavior number ${i + 1} with a long sentence about what the screen shows`).join("\n");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/## Behaviors\n\n<!--.*?-->/s, `## Behaviors\n\n${many}`));
  const brief = sessionBrief(vault, "alpha");
  assert.match(brief, new RegExp(`${specs.alpha.id} \\[active\\].*0 done`));
  assert.doesNotMatch(brief, /behavior number/);
  assert.ok(brief.length < 2500, `brief is ${brief.length} bytes`);
});

function gateRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canon-"));
  const vault = path.join(root, "vault");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  const counter = path.join(root, "runs");
  const exit = path.join(root, "exit");
  fs.writeFileSync(exit, "0");
  fs.writeFileSync(path.join(repo, "canon.gate.json"), JSON.stringify({ fast: [{ name: "fake", cmd: "node", args: ["-e", `require('fs').appendFileSync(${JSON.stringify(counter)},'x');process.exit(Number(require('fs').readFileSync(${JSON.stringify(exit)},'utf8')))`] }] }));
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  init(vault, { git: false });
  mapProject(vault, "demo", repo);
  const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0);
  return { vault, repo, runs, exit };
}

test("B6: the fast gate runs once per code change, passed or failed, never on an unchanged turn", () => {
  const { vault, repo, runs, exit } = gateRepo();
  markSession(vault, "demo", `gate-${Date.now()}`);
  const base = { baseCode: "" };
  const turn = () => stopReasons(vault, "demo", { ...base, since: Date.now() + 1e6 });
  turn();
  assert.equal(runs(), 0, "no code change, no run");
  fs.writeFileSync(path.join(repo, "a.txt"), "2\n");
  turn();
  assert.equal(runs(), 1, "changed code runs the gate");
  turn();
  turn();
  assert.equal(runs(), 1, "unchanged turns do not rerun it");
  fs.writeFileSync(exit, "1");
  fs.writeFileSync(path.join(repo, "a.txt"), "3\n");
  const failed = turn();
  assert.equal(runs(), 2);
  assert.ok(failed.some((r) => /fast gate failed/.test(r)));
  turn();
  assert.equal(runs(), 2, "a failed run is not repeated until the code changes");
});

function twoProjectsWithText() {
  const ctx = twoProjects();
  for (const slug of ["alpha", "beta"]) {
    const f = ctx.specs[slug].file;
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/## Goal\n\n<!--.*?-->/s, "## Goal\n\nThe zebra report is shown.").replace(/## Behaviors\n\n<!--.*?-->/s, "## Behaviors\n\n- [ ] B1: the zebra page opens"));
  }
  return ctx;
}

test("B7: text search and listings default to the mapped project, --all and --project widen", () => {
  const { vault, specs, repos } = twoProjectsWithText();
  const own = run(vault, repos.alpha, ["query", "zebra"]).stdout;
  assert.ok(own.includes(specs.alpha.id) && !own.includes(specs.beta.id), own);
  const all = run(vault, repos.alpha, ["query", "zebra", "--all"]).stdout;
  assert.ok(all.includes(specs.alpha.id) && all.includes(specs.beta.id), all);
  const other = run(vault, repos.alpha, ["query", "zebra", "--project", "beta"]).stdout;
  assert.ok(other.includes(specs.beta.id) && !other.includes(specs.alpha.id), other);
  const listed = run(vault, repos.alpha, ["query", "--type", "spec"]).stdout;
  assert.ok(listed.includes(specs.alpha.id) && !listed.includes(specs.beta.id), listed);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "canon-out-"));
  const none = run(vault, outside, ["query", "zebra"]).stdout;
  assert.ok(none.includes(specs.alpha.id) && none.includes(specs.beta.id), none);
});

test("B8: --open defaults to the mapped project, --all widens", () => {
  const { vault, specs, repos } = twoProjectsWithText();
  const own = run(vault, repos.alpha, ["query", "--open"]).stdout;
  assert.ok(own.includes("zebra") && !own.includes(specs.beta.id), own);
  const all = run(vault, repos.alpha, ["query", "--open", "--all"]).stdout;
  assert.ok(all.includes(specs.alpha.id) && all.includes(specs.beta.id), all);
});
