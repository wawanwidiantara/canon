// Moving the vault between devices through its own git remote.
// Pull is read-only for your work and never merges; push only happens when asked.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDir } from "./platform.mjs";
import { loadConfig } from "./vault.mjs";

const NET_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=5",
};

const run = (vault, args, { net = false, timeout = 20000 } = {}) => {
  const r = spawnSync("git", ["-C", vault, ...args], { encoding: "utf8", env: net ? NET_ENV : process.env, timeout });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), error: r.error };
};

export function vaultState(vault) {
  if (!fs.existsSync(path.join(vault, ".git"))) return { git: false };
  const remote = run(vault, ["remote"]).out.split("\n").filter(Boolean);
  const dirty = run(vault, ["status", "--porcelain"]).out.split("\n").filter(Boolean);
  const ahead = run(vault, ["rev-list", "--count", "@{u}..HEAD"]);
  return { git: true, hasRemote: remote.length > 0, dirty: dirty.length, ahead: ahead.ok ? Number(ahead.out) : null };
}

// Fast-forward pull. Skips (with a reason) rather than ever touching local edits.
export function pullVault(vault, { timeout = 8000 } = {}) {
  const s = vaultState(vault);
  if (!s.git) return { ok: false, skipped: "vault is not a git repo" };
  if (!s.hasRemote) return { ok: false, skipped: "vault has no remote" };
  if (s.dirty) return { ok: false, skipped: `vault has ${s.dirty} uncommitted change(s); run \`canon sync\`` };
  const r = run(vault, ["pull", "--ff-only", "--quiet"], { net: true, timeout });
  if (r.ok) return { ok: true };
  const why = r.error?.code === "ETIMEDOUT" ? "timed out" : (r.err.split("\n").pop() || "failed");
  return { ok: false, skipped: `pull ${why}` };
}

// Pull at most once per `minutes`, so reopening sessions is not slowed down.
export function pullIfDue(vault, { minutes = 10 } = {}) {
  const marker = path.join(os.tmpdir(), `canon-pull-${Buffer.from(vault).toString("hex").slice(-24)}`);
  try {
    if (Date.now() - fs.statSync(marker).mtimeMs < minutes * 60000) return null;
  } catch {
    // never pulled
  }
  fs.writeFileSync(marker, String(Date.now()));
  return pullVault(vault);
}

// Commit local changes, rebase onto the remote, push. Stops on any conflict.
// git's wording when it cannot talk to the remote at all (auth, DNS, timeout), as opposed to a merge conflict.
const UNREACHABLE = /permission denied|could not read from remote|could not resolve host|unable to access|connection (timed out|refused)|does not appear to be a git repository|authentication failed/i;

// A sync that could not finish is remembered on this device (never in the vault), so the next
// session brief can say so. A successful sync clears it.
const problemFile = (vault) => path.join(vault, ".canon", "sync-problem.txt");
export const readSyncProblem = (vault) => {
  try {
    return fs.readFileSync(problemFile(vault), "utf8").trim() || null;
  } catch {
    return null;
  }
};
const recordSyncProblem = (vault, text) => {
  fs.mkdirSync(path.dirname(problemFile(vault)), { recursive: true });
  fs.writeFileSync(problemFile(vault), text.split("\n")[0] + "\n");
};
const clearSyncProblem = (vault) => fs.rmSync(problemFile(vault), { force: true });

// The session-end sync: on unless sync.sessionEnd is false. It never throws and never edits a doc;
// a failure keeps the local commit and is recorded for the next session brief.
export function sessionEndSync(vault) {
  if (syncSettings(vault).sessionEnd === false) return { ran: false, why: "off" };
  try {
    return { ran: true, log: syncVault(vault) };
  } catch (e) {
    try {
      recordSyncProblem(vault, String(e?.message ?? e));
    } catch {
      // nothing more can be done
    }
    return { ran: true, error: String(e?.message ?? e) };
  }
}

export function syncVault(vault, { push = true, message } = {}) {
  const log = [];
  const s = vaultState(vault);
  if (!s.git) throw new Error("the vault is not a git repo; run `git init` in it first");
  if (s.dirty) {
    const host = os.hostname();
    run(vault, ["add", "-A"]);
    const c = run(vault, ["commit", "-q", "-m", message ?? `chore: sync vault from ${host}`]);
    if (!c.ok) throw new Error(`commit failed: ${c.err || c.out}`);
    log.push(`committed ${s.dirty} change(s)`);
  }
  if (!s.hasRemote) {
    log.push("no remote configured; nothing to pull or push");
    clearSyncProblem(vault);
    return log;
  }
  const pull = run(vault, ["pull", "--rebase", "--quiet"], { net: true, timeout: 60000 });
  if (!pull.ok) {
    run(vault, ["rebase", "--abort"]);
    if (UNREACHABLE.test(pull.err)) {
      throw new Error(`could not reach the remote (your changes are safe, committed locally):\n${pull.err}\nCheck \`git -C "${vault}" remote -v\`: the URL's SSH host must have a key on this machine, for example an alias from ~/.ssh/config. Then rerun \`canon sync\`.`);
    }
    throw new Error(`pull found a conflict, rebase aborted (your changes are safe, committed locally):\n${pull.err}\nResolve in the vault with git, then rerun \`canon sync\`.`);
  }
  log.push("pulled");
  if (push) {
    const p = run(vault, ["push", "--quiet"], { net: true, timeout: 60000 });
    if (!p.ok) {
      const hint = UNREACHABLE.test(p.err) ? ` Check \`git -C "${vault}" remote -v\` and your SSH key.` : "";
      throw new Error(`push failed: ${p.err}${hint}`);
    }
    log.push("pushed");
  }
  clearSyncProblem(vault);
  return log;
}

// Remember the vault location for this device.
export function setupDevice(vaultPath, { env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const vault = path.resolve(vaultPath);
  if (!fs.existsSync(path.join(vault, "canon.config.json"))) throw new Error(`${vault} is not a vault (no canon.config.json); run \`canon init\` there or clone your vault first`);
  const dir = configDir(env, platform, home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "vault"), vault + "\n");
  return { vault, file: path.join(dir, "vault") };
}

export function syncSettings(vault) {
  try {
    return { pullOnStart: true, digests: false, sessionEnd: true, ...(loadConfig(vault).sync ?? {}) };
  } catch {
    return { pullOnStart: false, digests: false };
  }
}
