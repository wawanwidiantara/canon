import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "./frontmatter.mjs";
import { writeAtomic, withLock } from "./fsx.mjs";
import { canonical, isReservedName } from "./platform.mjs";
import { ANCHORED, COMPLETABLE, SLUG_RE, TYPES } from "./schema.mjs";
import { getSection, isBlank, parseBehaviors, stripComments, updateBehavior } from "./markdown.mjs";
import { AGENTS } from "./gate.mjs";
import { validate } from "./validate.mjs";
import { anchorFor, checkAnchors, describeProblems, inWorktree, repoFor } from "./anchors.mjs";
import { findDoc, listDocs, loadConfig, lockVault, saveConfig } from "./vault.mjs";
import { isUrl, shapeProblem, splitEntry } from "./prototypes.mjs";
import { gitCommonDir, normalizeRemote, originOf } from "./remote.mjs";

const titleCase = (slug) => slug.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

function nextNumber(dir, prefix) {
  let max = 0;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      const m = new RegExp(`^${prefix}-(\\d+)-`).exec(f);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  return String(max + 1).padStart(3, "0");
}

const VAULT_README = `# Canon vault

Specs, phases, ADRs, lessons and notes for my projects, managed by the \`canon\` CLI
(canon). This repo is the single source of truth for project documentation.

- Create and change docs with \`canon\` (\`canon new\`, \`canon task\`, \`canon approve\`, \`canon complete\`). Do not hand-write frontmatter.
- \`canon validate\` checks every doc; \`canon query <words>\` searches them.
- \`projects/<slug>/\` holds one project: 00_context, 01_architecture, 02_specs, 03_phases, 04_audits, 05_lessons.
- \`.canon/\` is generated or per-device (search index, local repo paths) and is not committed.

Keep this repository private.
`;

export function init(vault, { git = true } = {}) {
  fs.mkdirSync(vault, { recursive: true });
  const readme = path.join(vault, "README.md");
  if (!fs.existsSync(readme)) fs.writeFileSync(readme, VAULT_README);
  if (git && !fs.existsSync(path.join(vault, ".git"))) {
    try {
      execFileSync("git", ["-C", vault, "init", "-q", "-b", "main"], { stdio: "ignore" });
    } catch {
      // git missing or too old for -b: leave the folder usable without it
    }
  }
  const cfg = path.join(vault, "canon.config.json");
  const ignore = path.join(vault, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, ".canon/\n");
  // Pin line endings so a Windows checkout does not rewrite every doc (and every hash).
  const attrs = path.join(vault, ".gitattributes");
  if (!fs.existsSync(attrs)) fs.writeFileSync(attrs, "* text=auto eol=lf\n");
  if (!fs.existsSync(cfg)) fs.writeFileSync(cfg, JSON.stringify({ schema_version: 1, projects: {}, sync: { pullOnStart: true, digests: false }, ratify: "ask", agents: Object.fromEntries(AGENTS.map((a) => [a, false])) }, null, 2) + "\n");
}

// Maps a project to a repo on this device. The repo's git remote is recorded in
// the shared config, so other devices recognize the same repo without mapping.
export function mapProject(vault, slug, repo, { remote } = {}) {
  if (!SLUG_RE.test(slug)) throw new Error(`bad project slug '${slug}'`);
  return lockVault(vault, "config", () => {
    const config = loadConfig(vault);
    config.projects ??= {};
    // Mapped from inside a linked worktree: map the main checkout, not the worktree.
    const common = gitCommonDir(canonical(repo));
    const abs = common && path.basename(common) === ".git" ? canonical(path.dirname(common)) : canonical(repo);
    const found = remote ?? originOf(abs);
    config.projects[slug] = { ...config.projects[slug], repo: abs };
    const norm = normalizeRemote(found);
    if (norm) config.projects[slug].remote = norm;
    saveConfig(vault, config);
    return norm;
  });
}

// Creates a doc from the schema. Returns { id, file }.
export function newDoc(vault, { type, project, slug, title, depends = [], stack = [], ui = false }) {
  const def = TYPES[type];
  if (!def) throw new Error(`unknown type '${type}'`);
  if (ui && type !== "spec") throw new Error("--ui is only for specs");
  if (!SLUG_RE.test(slug)) throw new Error(`slug must be kebab-case, got '${slug}'`);
  if (!SLUG_RE.test(project)) throw new Error(`project must be kebab-case, got '${project}'`);
  if (project === "global" && isReservedName(slug)) throw new Error(`'${slug}' is a reserved file name on Windows`);
  if (type === "global-rule" && project !== "global") throw new Error("global-rule uses project 'global'");
  if (type !== "global-rule" && project === "global") throw new Error("only global-rule uses project 'global'");

  const dir =
    project === "global" ? path.join(vault, def.dir) : path.join(vault, "projects", project, def.dir);
  const base = project === "global" ? "" : `${project}-`;
  return withLock(path.join(vault, ".canon", "locks", `${base}${type}`.replace(/[^\w-]/g, "_")), () => create());

  function create() {
    const id = def.numbered
      ? `${base}${type}-${nextNumber(dir, `${base}${type}`)}-${slug}`
      : `${base}${slug}`;
    const file = path.join(dir, `${id}.md`);
    if (fs.existsSync(file)) throw new Error(`already exists: ${file}`);

    const data = {
      id,
      type,
      project,
      stack,
      status: "draft",
      depends_on: depends.map((d) => `[[${d}]]`),
    };
    if (type === "spec") data.anchors = [];
    if (ui) data.ui = "true";
    if (type === "phase") data.owns = [];
    if (type === "lesson") data.enforced = "false";

    const body =
      `\n# ${title ?? titleCase(slug)}\n\n` +
      def.sections.map(([h, hint]) => `## ${h}\n\n<!-- ${hint} -->\n`).join("\n");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, stringify(data, body), { flag: "wx" });
    return { id, file, heading: title ?? titleCase(slug) };
  }
}

function mustDoc(vault, id) {
  const doc = findDoc(vault, id);
  if (!doc || !doc.data) throw new Error(`no doc with id '${id}'`);
  return doc;
}

function write(doc, data, body) {
  writeAtomic(doc.file, stringify(data, body));
}

export function setTask(vault, specId, bid, state, test, { reopen = false } = {}) {
  return lockVault(vault, `doc-${specId}`, () => setTaskLocked(vault, specId, bid, state, test, reopen));
}

function setTaskLocked(vault, specId, bid, state, test, reopen) {
  const doc = mustDoc(vault, specId);
  if (doc.data.type !== "spec") throw new Error(`${specId} is not a spec`);
  const b = parseBehaviors(doc.body).items.find((x) => x.id === bid);
  if (!b) throw new Error(`behavior ${bid} not found in ${specId}`);
  // A finished behavior stays finished unless the caller says it is being reopened.
  if (b.state === "done" && state && state !== "done" && !reopen) throw new Error(`${bid} is done; pass --reopen to set it back to ${state}`);
  const testRef = test ?? b.test;
  if (state === "done") {
    if (!testRef) throw new Error(`${bid} needs a test before it can be done (pass --test path::name)`);
    const repo = repoFor(loadConfig(vault), doc.data.project);
    if (repo) {
      const f = path.join(repo, testRef.split("::")[0]);
      if (!fs.existsSync(f)) throw new Error(`test file not found: ${f}`);
    }
  }
  write(doc, doc.data, updateBehavior(doc.body, bid, { state, test }));
}

// A person confirms by hand a behavior that has no automated test. The hook asks before this runs.
export function confirmBehavior(vault, specId, bids) {
  const ids = [].concat(bids);
  return lockVault(vault, `doc-${specId}`, () => {
    const doc = mustDoc(vault, specId);
    if (doc.data.type !== "spec") throw new Error(`${specId} is not a spec`);
    const items = parseBehaviors(doc.body).items;
    const problems = [];
    for (const bid of ids) {
      const b = items.find((x) => x.id === bid);
      if (!b) problems.push(`behavior ${bid} not found in ${specId}`);
      else if (b.test) problems.push(`${bid} already links a test (${b.test}); a behavior carries a test or a hand confirmation, not both`);
    }
    if (problems.length) throw new Error(ids.length > 1 ? `nothing confirmed:\n${problems.map((m) => `- ${m}`).join("\n")}` : problems[0]);
    const today = new Date().toISOString().slice(0, 10);
    write(doc, doc.data, ids.reduce((body, bid) => updateBehavior(body, bid, { state: "done", manual: today }), doc.body));
  });
}

export function addAnchors(vault, docId, relPaths) {
  return lockVault(vault, `doc-${docId}`, () => addAnchorsLocked(vault, docId, relPaths));
}

function addAnchorsLocked(vault, docId, relPaths) {
  const doc = mustDoc(vault, docId);
  if (!ANCHORED.includes(doc.data.type)) throw new Error(`${docId} is a ${doc.data.type}; only ${ANCHORED.join(", ")} docs take anchors`);
  const config = loadConfig(vault);
  const repo = repoFor(config, doc.data.project);
  if (!repo) throw new Error(`project '${doc.data.project}' has no repo mapped; run \`canon map\``);
  // Anchors hashed from a worktree describe that branch; from the main checkout the same spec would look stale.
  if (inWorktree(config, doc.data.project)) throw new Error("refusing to anchor from inside a worktree: the hashes would describe this branch, not the project. Anchor from the main checkout after the branch lands.");
  const current = new Map((doc.data.anchors ?? []).map((a) => [a.slice(0, a.lastIndexOf("@")), a]));
  for (const p of relPaths) current.set(p, anchorFor(repo, p));
  const at = gitPoint(repo);
  write(doc, { ...doc.data, anchors: [...current.values()], ...(at ? { verified_at: at } : {}) }, doc.body);
}

// "branch@shortsha" of the repo right now, or null outside git.
export function gitPoint(repo) {
  try {
    const run = (a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const sha = run(["rev-parse", "--short", "HEAD"]);
    const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
    return `${branch}@${sha}`;
  } catch {
    return null;
  }
}

// Active specs, ADRs and data models whose anchored code changed or vanished. Pass a project to look at one.
export function findStale(vault, project = null) {
  const config = loadConfig(vault);
  const out = [];
  for (const d of listDocs(vault)) {
    if (!ANCHORED.includes(d.data?.type) || d.data.status !== "active") continue;
    if (project && d.data.project !== project) continue;
    const anchors = d.data.anchors ?? [];
    if (!anchors.length) continue;
    const repo = repoFor(config, d.data.project);
    if (!repo) {
      out.push({ id: d.data.id, problems: [{ anchor: "-", kind: "no-repo-mapped" }] });
      continue;
    }
    const problems = checkAnchors(repo, anchors);
    if (problems.length) out.push({ id: d.data.id, problems, verified_at: d.data.verified_at ?? null, now: gitPoint(repo) });
  }
  return out;
}

const DIFF_CAP = 60;

// What changed under each stale doc: for every changed or missing anchored file, the diff
// since the commit the doc was last confirmed on (verified_at), cut to DIFF_CAP lines.
export function staleDiff(vault, stale = findStale(vault)) {
  const config = loadConfig(vault);
  const out = [];
  for (const s of stale) {
    const project = findDoc(vault, s.id)?.data?.project;
    const repo = project && repoFor(config, project);
    if (!repo) continue;
    const sha = (s.verified_at ?? "").split("@")[1] ?? null;
    const files = [];
    for (const p of s.problems) {
      if (!["changed", "missing"].includes(p.kind)) continue;
      const rel = p.anchor.slice(0, p.anchor.lastIndexOf("@"));
      if (p.kind === "missing") {
        files.push({ path: rel, note: sha ? `deleted since ${sha}` : "deleted; no recorded commit" });
        continue;
      }
      if (!sha) {
        files.push({ path: rel, note: "no recorded commit, so no comparison is possible" });
        continue;
      }
      try {
        const raw = execFileSync("git", ["-C", repo, "diff", sha, "--", rel], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        const lines = raw.split("\n");
        const body = lines.slice(Math.max(0, lines.findIndex((l) => l.startsWith("@@"))));
        const shown = body.slice(0, DIFF_CAP).join("\n");
        files.push({ path: rel, diff: body.length > DIFF_CAP ? `${shown}\n... ${body.length - DIFF_CAP} more lines not shown` : shown.trimEnd() });
      } catch {
        files.push({ path: rel, note: `commit ${sha} not found in this repo, so no comparison is possible` });
      }
    }
    if (files.length) out.push({ id: s.id, files });
  }
  return out;
}

export function markStale(vault, project = null) {
  const stale = findStale(vault, project);
  // From a linked worktree the stale list describes a branch, not the project, and
  // the status lives in the shared vault. Marking from here would flip it for every session.
  const config = loadConfig(vault);
  for (const s of stale) {
    const project = findDoc(vault, s.id)?.data?.project;
    if (project && inWorktree(config, project)) {
      throw new Error("refusing to mark docs stale from inside a worktree: the result describes this branch, not the project. Run `canon stale --mark` in the main checkout (after the branch lands).");
    }
  }
  for (const s of stale) {
    lockVault(vault, `doc-${s.id}`, () => {
      const doc = mustDoc(vault, s.id);
      write(doc, { ...doc.data, status: "needs-review" }, doc.body);
    });
  }
  return stale;
}

// Human confirms the spec still matches the code: re-hash and reactivate.
export function verifySpec(vault, specId, { strict = false } = {}) {
  return lockVault(vault, `doc-${specId}`, () => verifySpecLocked(vault, specId, strict));
}

// Read-only look at specs: validation findings and test links, nothing written. With no ids it covers
// every active and needs-review spec of the project. Returns one line per problem.
export function checkSpecs(vault, project, ids = []) {
  const docs = ids.length
    ? ids.map((id) => mustDoc(vault, id))
    : listDocs(vault).filter((d) => d.data?.type === "spec" && d.data.project === project && ["active", "needs-review"].includes(d.data.status));
  const config = loadConfig(vault);
  const out = [];
  for (const doc of docs) {
    for (const f of findingsFor(vault, doc)) out.push(`${doc.data.id}: ${f.slice(f.indexOf(": ") + 2)}`);
    const repo = repoFor(config, doc.data.project);
    if (!repo) {
      out.push(`${doc.data.id}: project '${doc.data.project}' has no repo mapped`);
      continue;
    }
    const links = testLinkProblems(repo, doc.data.id, doc.body);
    out.push(...links.missing, ...links.warnings);
  }
  return out;
}

// Static look at the test links of the done behaviors: the file must exist, and its text should hold the
// test name. It cannot tell that a test still runs or still covers the behavior.
function testLinkProblems(repo, specId, body) {
  const missing = [];
  const warnings = [];
  for (const b of parseBehaviors(body).items) {
    if (b.state !== "done" || !b.test) continue;
    const [file, ...rest] = b.test.split("::");
    const name = rest.join("::");
    const full = path.join(repo, file);
    if (!fs.existsSync(full)) {
      missing.push(`${specId} ${b.id}: test file ${file} does not exist`);
      continue;
    }
    if (name && !fs.readFileSync(full, "utf8").includes(name)) warnings.push(`${specId} ${b.id}: the name "${name}" does not appear in ${file}`);
  }
  return { missing, warnings };
}

function verifySpecLocked(vault, specId, strict = false) {
  const doc = mustDoc(vault, specId);
  const findings = findingsFor(vault, doc);
  if (findings.length) throw new Error(`cannot verify ${specId}: it has validation findings.\n${findings.map((f) => `- ${f.slice(f.indexOf(": ") + 2)}`).join("\n")}\nFix them, then run \`canon verify ${specId}\` again.`);
  const repo = repoFor(loadConfig(vault), doc.data.project);
  if (!repo) throw new Error(`project '${doc.data.project}' has no repo mapped`);
  const links = testLinkProblems(repo, specId, doc.body);
  if (links.missing.length) throw new Error(`cannot verify ${specId}: a linked test is gone.\n${links.missing.map((m) => `- ${m}`).join("\n")}\nRestore the test or point the behavior at the new one with \`canon task ${specId} <B#> done --test path::name\`.`);
  if (strict && links.warnings.length) throw new Error(`cannot verify ${specId}: a linked test name is not in its file.\n${links.warnings.map((m) => `- ${m}`).join("\n")}\nFix the name or point the behavior at the right test with \`canon task ${specId} <B#> done --test path::name\`.`);
  const anchors = (doc.data.anchors ?? []).map((a) => anchorFor(repo, a.slice(0, a.lastIndexOf("@"))));
  const status = doc.data.status === "needs-review" ? "active" : doc.data.status;
  const at = gitPoint(repo);
  write(doc, { ...doc.data, anchors, status, ...(at ? { verified_at: at } : {}) }, doc.body);
  return { warnings: links.warnings };
}


// Adds a prototype link to a spec or context doc (`kind` prototype), or records why a spec has none (`kind` none).
// A repo path must be tracked by git so every device can get the file; that check runs here, once.
export function linkDoc(vault, id, kind, target, note = "") {
  return lockVault(vault, `doc-${id}`, () => {
    const doc = mustDoc(vault, id);
    if (kind === "none") {
      if (doc.data.type !== "spec") throw new Error("a reason for no prototype is only for specs");
      const reason = String(target ?? "").trim();
      if (!reason) throw new Error("none needs a reason, for example: canon link <id> none \"follows the Opex screens\"");
      write(doc, { ...doc.data, no_prototype: reason }, doc.body);
      return `no_prototype: ${reason}`;
    }
    if (kind !== "prototype") throw new Error(`link kind is prototype or none, not "${kind}"`);
    if (!["spec", "context"].includes(doc.data.type)) throw new Error("prototype links are only for specs and context docs");
    const bad = shapeProblem(target);
    if (bad) throw new Error(`"${target}" ${bad}`);
    if (!isUrl(target)) {
      const repo = repoFor(loadConfig(vault), doc.data.project);
      if (!repo) throw new Error(`project '${doc.data.project}' has no repo mapped on this device, so ${target} cannot be checked`);
      try {
        execFileSync("git", ["-C", repo, "ls-files", "--error-unmatch", "--", target], { stdio: "ignore" });
      } catch {
        throw new Error(`${target} is not tracked by git in ${repo}; commit it first so other devices get it, or use a URL`);
      }
    }
    const list = Array.isArray(doc.data.prototypes) ? doc.data.prototypes : [];
    if (list.some((e) => splitEntry(e).target === target)) return list.join("\n");
    const entry = note ? `${target} ${String(note).replace(/\s+/g, " ").trim()}` : target;
    const next = [...list, entry];
    write(doc, { ...doc.data, prototypes: next }, doc.body);
    return next.join("\n");
  });
}

// Sections `canon note` may append to.
export const NOTE_SECTIONS = ["Implementation Decisions", "Testing Decisions"];

// Appends one bullet to a decisions section of a spec. The file is written, checked, and put back if the
// edit adds a validation finding, so a refused note changes nothing.
export function noteSpec(vault, specId, section, text) {
  return lockVault(vault, `doc-${specId}`, () => {
    const doc = mustDoc(vault, specId);
    if (doc.data.type !== "spec") throw new Error(`${specId} is not a spec`);
    if (!NOTE_SECTIONS.includes(section)) throw new Error(`note can add to ${NOTE_SECTIONS.join(" or ")}, not "${section}"`);
    const line = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!line) throw new Error("note needs text");
    const lines = doc.body.split("\n");
    const start = lines.findIndex((l) => l.trim() === `## ${section}`);
    if (start === -1) throw new Error(`${specId} has no ## ${section} section`);
    let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
    if (end === -1) end = lines.length;
    let last = end - 1;
    while (last > start && !lines[last].trim()) last--;
    lines.splice(last + 1, 0, `- ${line}`);
    const before = new Set(findingsFor(vault, doc));
    write(doc, doc.data, lines.join("\n"));
    const added = findingsFor(vault, doc).filter((f) => !before.has(f));
    if (added.length) {
      write(doc, doc.data, doc.body);
      throw new Error(`note not added to ${specId}; it would add ${added.length} validation finding(s):\n${added.map((f) => `- ${f.slice(f.indexOf(": ") + 2)}`).join("\n")}`);
    }
    return getSection(lines.join("\n"), section).trim();
  });
}

// ---- lifecycle -------------------------------------------------------------


const REF_RE = /^- \[\[([^\]#]+)#(B\d+)\]\]\s*$/;

const relOf = (vault, doc) => path.relative(vault, doc.file);
const findingsFor = (vault, doc) => validate(vault).filter((f) => f.startsWith(`${relOf(vault, doc)}:`));

// draft -> active. The doc must pass validation as an active doc, otherwise it
// is left as a draft.
export function approve(vault, id) {
  return lockVault(vault, `doc-${id}`, () => approveLocked(vault, id));
}

function approveLocked(vault, id) {
  const doc = mustDoc(vault, id);
  if (doc.data.status !== "draft") throw new Error(`${id} is ${doc.data.status}, only drafts can be approved`);
  write(doc, { ...doc.data, status: "active" }, doc.body);
  const problems = findingsFor(vault, doc);
  if (problems.length) {
    write(doc, doc.data, doc.body); // revert to draft
    throw new Error(`${id} is not ready:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  }
}

function specProblems(vault, specId) {
  const doc = mustDoc(vault, specId);
  const open = parseBehaviors(doc.body).items.filter((b) => b.state !== "done");
  const out = open.map((b) => `${specId} ${b.id} is ${b.state}: ${b.text}`);
  for (const s of findStale(vault)) if (s.id === specId) out.push(`${specId} is stale (${describeProblems(s.problems)}); update it, then \`canon verify ${specId}\``);
  if (doc.data.status === "needs-review") out.push(`${specId} needs review; update it, then \`canon verify ${specId}\``);
  return out;
}

// active -> completed, only when the work is really done.
//  phase: every behavior it lists is done and its specs are not stale
//  spec:  every behavior is done and the spec is not stale
//  other: just needs to validate
export function complete(vault, id) {
  return lockVault(vault, `doc-${id}`, () => completeLocked(vault, id));
}

function completeLocked(vault, id) {
  const doc = mustDoc(vault, id);
  if (!COMPLETABLE.includes(doc.data.status)) throw new Error(`${id} is ${doc.data.status}; only active docs can be completed`);
  const problems = completionProblems(vault, id);
  if (problems.length) throw new Error(`cannot complete ${id}:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  write(doc, { ...doc.data, status: "completed" }, doc.body);
}

// Everything that stops a doc from being completed right now. Empty means it can be.
export function completionProblems(vault, id) {
  const doc = mustDoc(vault, id);
  const problems = [];
  if (doc.data.type === "phase") {
    const sec = getSection(doc.body, "Behaviors");
    const specs = new Set();
    const wanted = [];
    for (const line of stripComments(sec ?? "").split("\n")) {
      const m = REF_RE.exec(line.trim());
      if (m) (specs.add(m[1]), wanted.push([m[1], m[2]]));
    }
    if (!wanted.length) problems.push(`${id} lists no behaviors`);
    for (const [specId, bid] of wanted) {
      const spec = findDoc(vault, specId);
      const b = spec && parseBehaviors(spec.body).items.find((x) => x.id === bid);
      if (!b) problems.push(`${specId}#${bid} does not exist`);
      else if (b.state !== "done") problems.push(`${specId} ${bid} is ${b.state}: ${b.text}`);
    }
    const stale = findStale(vault);
    for (const s of specs) {
      const st = stale.find((x) => x.id === s);
      if (st) problems.push(`${s} is stale (${describeProblems(st.problems)}); update it, then \`canon verify ${s}\``);
      const sd = findDoc(vault, s);
      if (sd?.data?.status === "needs-review") problems.push(`${s} needs review; update it, then \`canon verify ${s}\``);
    }
  } else if (doc.data.type === "spec") {
    problems.push(...specProblems(vault, id));
  }
  problems.push(...findingsFor(vault, doc));
  return problems;
}

// Replace a doc with another instead of deleting or archiving it.
export function supersede(vault, oldId, newId) {
  if (oldId === newId) throw new Error("a doc cannot supersede itself");
  const [a, b] = [oldId, newId].sort();
  return lockVault(vault, `doc-${a}`, () => lockVault(vault, `doc-${b}`, () => supersedeLocked(vault, oldId, newId)));
}

function supersedeLocked(vault, oldId, newId) {
  if (oldId === newId) throw new Error("a doc cannot supersede itself");
  const oldDoc = mustDoc(vault, oldId);
  const newDoc_ = mustDoc(vault, newId);
  if (oldDoc.data.project !== newDoc_.data.project) throw new Error("both docs must belong to the same project");
  if (oldDoc.data.status === "superseded") throw new Error(`${oldId} is already superseded`);
  if (newDoc_.data.status === "superseded") throw new Error(`${newId} is itself superseded`);
  write(oldDoc, { ...oldDoc.data, status: "superseded", superseded_by: newId }, oldDoc.body);
}

// Mark a lesson as enforced once a check exists that prevents the mistake.
export function enforce(vault, lessonId) {
  return lockVault(vault, `doc-${lessonId}`, () => enforceLocked(vault, lessonId));
}

function enforceLocked(vault, lessonId) {
  const doc = mustDoc(vault, lessonId);
  if (doc.data.type !== "lesson") throw new Error(`${lessonId} is not a lesson`);
  if (isBlank(getSection(doc.body, "Prevention") ?? "")) throw new Error("fill the Prevention section with the check that now exists before enforcing");
  write(doc, { ...doc.data, enforced: "true" }, doc.body);
}
