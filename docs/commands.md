# Commands

Every command works from anywhere inside a mapped repo or the vault. The vault is found from `$CANON_VAULT`, then the nearest `canon.config.json` above the current folder (inside a vault you work on that vault), then the path `canon setup` saved in the file `vault` in the config folder (`~/.config/canon/` on Linux and macOS, `%APPDATA%\canon\` on Windows).

## Set up

| Command | What it does |
|---|---|
| `canon init [dir] [--no-git]` | Creates a vault: config, README, `.gitignore`, and a git repo on `main`. |
| `canon setup [vault-dir]` | Remembers where the vault is on this device. |
| `canon map <project> <repo-path> [--remote URL]` | Maps a repo on this device and saves its git remote in the shared config, so other devices find it by themselves. |
| `canon doctor` | Checks Node, git, the vault, mapped repos, the `Bash(canon:*)` permission and optional tools. For each mapped repo that uses Playwright it also checks the package, the downloaded Chromium (default folder per OS, or `PLAYWRIGHT_BROWSERS_PATH`) and, on Linux, the system libraries the browser needs. Set `browserTests: false` on a project in the vault config to skip these checks for it. Prints a fix for each problem. It never installs anything. |
| `canon codegraph [project] [--setup [--yes]]` | Shows how codegraph is set up. `--setup` plans only the missing pieces; `--yes` applies them. |

## Write and track docs

| Command | What it does |
|---|---|
| `canon new <type> <project> <slug> [--title T] [--depends id,id] [--stack a,b]` | Creates a doc with the id, filename, frontmatter and section headings in place. Types are listed in [schema.md](schema.md). |
| `canon task <spec-id> <B#> <todo\|doing\|done> [--test path::name] [--reopen]` | Moves a behavior. `done` needs a test, and the test file must exist. A done behavior only moves back with `--reopen`. |
| `canon --version`, `canon -v` | Prints the version of the copy you are running. |
| `canon anchor <doc-id> <path...>` | Records the code files a spec, ADR or data model makes claims about, with a hash of each. Refused inside a linked worktree: anchor from the main checkout after the branch lands. |
| `canon approve <id>` | Draft to active, only if the doc validates as active. Asks you to confirm every time. |
| `canon complete <id>` | Active to completed. A spec or phase needs every behavior done and no stale code. |
| `canon supersede <old-id> <new-id>` | Replaces a doc. The old one is kept for history and hidden from search. Asks you to confirm every time. |
| `canon enforce <lesson-id>` | Marks a lesson enforced once a check prevents the mistake. |
| `canon skip-docs` | Says the current code changes need no doc. Tied to the exact changes, so new ones ask again. |

## Check

| Command | What it does |
|---|---|
| `canon validate` | Checks every doc: frontmatter, ids, links, sections, behaviors, anchors. Exit 1 on findings. |
| `canon stale [--mark] [--diff] [--all]` | Lists, for the project mapped to the current repo (`--all`: every project; outside a mapped repo: every project), specs, ADRs and data models whose code changed. `--mark` sets `needs-review`. `--diff` shows, for each stale doc, the changed lines of its anchored files since the commit it was last confirmed on, cut to 60 lines per file. |
| `canon verify <doc-id>... [--strict]` | Confirms a doc matches the code, re-hashes the anchors and records the branch and commit. For a spec it also looks at the test links of its done behaviors: it refuses when a linked test file is gone, and warns when a test name no longer appears in its file. This is a text check; it does not run the tests. With `--strict` a missing test name is an error (exit 1) and nothing is written. |
| `canon verify --check [doc-id...]` | Read-only. Prints the validation findings and the test-link problems of the given docs, or of every active and needs-review spec of this project, and writes nothing. Exit 1 on any problem, so it can be a gate step. |
| `canon confirm <spec-id> <B#>...` | Marks one or more behaviors of a spec done by hand (all or none), for behaviors with no automated test, and records `(manual: date)`. The hook asks you before it runs, even when `ratify` is `auto`. |
| `canon status [project]` | Behavior progress per spec. |
| `canon mutate [--base B] [--run]` | Picks the mutation tool for the repo, scoped to changed files. `--run` runs it and prints survivors only. |
| `canon claim <phase-id> [--agent A] [--no-worktree]` | Takes an approved phase. Refuses a phase that is not `active`, waits on unfinished dependencies, has no `owns`, or owns paths another live claim owns. Creates the git worktree `<repo>-wt/<phase-id>` on branch `canon/<phase-id>` and records the base commit. Claims are device-local (`.canon/claims.json`). |
| `canon release <phase-id> [--remove-worktree]` | Gives the phase back. |
| `canon ready [project]` | Approved phases that can start now, and the reason each other one cannot. |
| `canon board` | Live claims: holder, behaviors done, branch, claim time. |
| `canon land <phase-id> [--no-merge]` | Lands a claimed phase, stopping at the first problem with main untouched: worktree and main clean, commits exist, every changed file inside `owns`, every behavior of the phase done, rebase onto main (a conflict is aborted and the files named), `regen` commands from `canon.gate.json` (changes committed), the full gate, main unchanged during the gate, then `merge --no-ff`. After the merge it re-verifies delivered specs whose changed anchors all sit inside `owns`, completes the phase, removes the worktree and branch and releases the claim. Run it from the main checkout. One land at a time per project. `--no-merge` stops with a ready branch. |
| `canon check-owns <phase-id>` | Files changed since the claim that the phase does not own. Exit 1 if any. |
| `canon qs <command> ...` | Runs Quicksilver through Canon's checks (project setting, API host, input paths). The only way agents may run it in a mapped project. See [integrations](integrations.md). |
| `canon gate init [--e2e]` | Writes `canon.gate.json` in the repo from lint, type-check and test scripts it already defines. It adds no tool flags of its own. Browser tests are opt-in, since they slow every land and you can often check a screen faster by hand. With `--e2e`, and when the repo uses Playwright, it adds a browser-test command to the full gate: the repo's own `test:e2e` (or `e2e`, `test:playwright`) script, otherwise `npx --no-install playwright test`, and nothing when `test` already runs Playwright. |
| `canon gate fast` / `canon gate full` | Runs the repo's gate and stops at the first failure. `full` runs `fast` first. Exit 1 on failure. A Stop hook runs `fast` when code changed this session (`projects.<slug>.gate.onStop = false` turns it off). While another herdr terminal is working in the repo or one of its worktrees, the Stop hook skips the stale-spec, changed-code and gate checks and runs them at the next stop with none working (`projects.<slug>.stop.waitForWorkers = false` turns this off). |
| `canon check [--run] [--fast] [--base B]` | Quality checks on changed files. `--fast` skips slow tools. |

## Find

| Command | What it does |
|---|---|
| `canon query <text> [--project P or --all] [--type T] [--status S] [--limit N]` | Full-text search of the project mapped to the current repo (`--all`: every project; outside a mapped repo: every project). with ranked, one-line results. |
| `canon link <spec-id> prototype <url-or-path> [--note "text"]` | Adds a prototype link to a spec or context doc: any http(s) URL, or a path inside the repo that git tracks. `canon link <spec-id> none "reason"` records why a screen spec has none. |
| `canon note <spec-id> --section <name> "text"` | Adds one bullet to a spec's Implementation Decisions or Testing Decisions. Writes nothing if the edit would add a validation finding. |
| `canon query --governs <path> [--all]` | Specs that govern a code file, in the project mapped to the current repo (`--all`: every project). |
| `canon query --deps <id>` / `--dependents <id>` | What a doc builds on, and what builds on it. |
| `canon query --prototypes [--project P or --all]` | The prototype links of the mapped project's docs. |
| `canon query --open [--project P or --all]` | Unfinished behaviors. |
| `canon query --active <project> [--type T]` | One line per current doc. |
| `canon show <id> [--section S]` | Prints a doc or a single section. |
| `canon index` | Rebuilds the search index. Queries do this on their own when docs change. |

## Learn and sync

| Command | What it does |
|---|---|
| `canon digest <transcript.jsonl> [--project P]` | Summarizes a session. The session-end hook does this for you. |
| `canon retro [project] [--done]` | Reports on session digests since the last retro, including which skills and subagents ran. `--done` marks them reviewed. The session brief says a retro is due once three corrections have piled up. Before it reports, it rebuilds the digest of any transcript of this project that is new or was saved by older rules; the session start does the same for about 5 seconds. Hook and compaction text never counts as a correction. |
| `canon usage [project]` | Tokens per week, costliest sessions, most used tools. |
| `canon sync [--pull-only]` | Commits vault changes, rebases on the remote, pushes. Stops on a conflict and keeps your commit. |
