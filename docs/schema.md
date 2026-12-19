# Canon schema

The source of truth is `src/schema.mjs`. This page explains it.

## Layout

```
<vault>/
  canon.config.json            shared via git: schema_version, sync, ratify ("ask", "auto" or per type), agents, quicksilverHosts, projects -> { remote, checks, mutation, quicksilver, browserTests }
  .canon/local.json            per device, not committed: projects -> { repo: /abs/path }
  00_global_standards/         type global-rule, project "global", bare id
  projects/<slug>/
    00_context/                context; discovery/ for type discovery
    01_architecture/           adr, data-model
    02_specs/                  spec
    03_phases/                 phase
    04_audits/                 audit
    05_lessons/                lesson
```

## Frontmatter

Required on every doc: `id`, `type`, `project`, `stack` (array), `status`, `depends_on` (array of `"[[id]]"`).

- `id` equals the filename. Project docs start with `<project>-`.
- Numbered types (discovery, adr, spec, phase, audit, lesson) get `<project>-<type>-<NNN>-<slug>`. Unnumbered types get `<project>-<slug>`.
- `status`: `draft`, `active`, `needs-review`, `superseded`, `completed`.
  - `needs-review` is set by `canon stale --mark` when anchored code changed. Re-confirm with `canon verify`.
  - `superseded` needs `superseded_by: <id>`.
- spec, adr and data-model docs may carry `anchors: ["path/in/repo@<12 hex>"]`. A spec gets an empty list from `canon new`; the other two get one on the first `canon anchor`.
- lesson adds `enforced: true|false`.

## Required sections (`## Heading`)

| type | sections |
|---|---|
| global-rule | Rule |
| discovery | Question, Findings, Sources |
| context, data-model | Summary |
| adr | Context, Decision, Consequences |
| spec | Goal, Behaviors, Non-goals |
| phase | Objective, Behaviors, Dependencies |
| audit | Scope, Findings |
| lesson | Mistake, Evidence, Prevention |

`canon new` writes each heading with an HTML comment saying what belongs there. Active docs may not leave a section empty.

## Behaviors

In a spec: `- [ ] B1: statement (test: tests/X.php::name)`. States: `[ ]` todo, `[~]` doing, `[x]` done. Done needs a test; `canon task` also checks the file exists when the project's repo is mapped. A behavior with no automated test is confirmed by a person with `canon confirm`, which writes `(manual: 2026-11-08)` in place of the test link. The brief shows how many done behaviors were confirmed by hand. An open behavior can end with `(by hand)` to say a person must check it: it is counted as `awaiting you`, left out of todo and doing, and the marker is dropped when it is confirmed. Counts read `3 done, 4 doing (2 without a test), 5 todo, 2 awaiting you`.

In a phase: `- [[spec-id#B1]]`. The target spec and behavior must exist.

A phase may carry `owns: ["src/auth/", "tests/auth/**"]` in its frontmatter: the repo paths its work may touch. Entries are directories (trailing `/`), exact files or globs (`*`, `**`). They must stay inside the repo. `canon claim` needs a non-empty `owns`.

## Anchors and staleness

`canon anchor <spec> <path...>` stores a short sha256 of each governed file. `canon stale` compares those hashes to the repo. A mismatch or missing file means the spec may no longer be true. `canon stale --mark` sets `needs-review`; `canon verify <spec>` re-hashes after a human or the agent has confirmed the spec still matches.

This catches code that moved under a spec. It cannot catch prose that was already wrong, so specs still need an occasional read.

## Devices

The vault is its own git repo. `canon.config.json` is shared; repo paths are per device in `.canon/local.json`. A project's repo is identified by its normalized git remote (`github.com/owner/repo`; ssh host aliases are folded), so the same project is found on any device. Anchor hashes fold CRLF to LF, so a Windows and a Linux checkout agree.

## Prototype links

Specs and context docs may carry `prototypes: ["https://x.example/p Figma, approved 2026-12-07", "design/list.png"]` in frontmatter: each entry is one target, an http(s) URL or a path relative to the repo, then an optional note. Any design tool works; canon never opens a link. A path must be tracked by git in the repo (checked once, by `canon link`), so every device can get the file. A spec with `ui: true` (set by `canon new spec ... --ui`) cannot be approved without `prototypes:` or `no_prototype: "reason"`. The word `prototype` also names a code fence for decision snippets in spec prose; the two are unrelated.
