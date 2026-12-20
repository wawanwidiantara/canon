// Keeps stored digests in step with the transcripts: a session that has not ended has no digest yet,
// and a digest saved by older rules still holds harness text. Rebuilds both from the transcript.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoFor } from "./anchors.mjs";
import { buildDigest, digestFile, isOldDigest, lastRetro, saveDigest } from "./digest.mjs";
import { loadConfig } from "./vault.mjs";

// Claude Code names a project's transcript folder after its working directory.
const encode = (p) => p.replace(/[^A-Za-z0-9]/g, "-");
const claudeRoot = () => process.env.CANON_CLAUDE_PROJECTS || path.join(os.homedir(), ".claude", "projects");

// Transcript folders of the mapped repo and its linked worktrees that exist on this device.
export function transcriptDirs(vault, project, root = claudeRoot()) {
  const repo = repoFor(loadConfig(vault), project, "/");
  if (!repo) return [];
  const trees = new Set([repo]);
  try {
    for (const l of execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")) {
      if (l.startsWith("worktree ")) trees.add(l.slice(9).trim());
    }
  } catch {}
  return [...trees].map((t) => path.join(root, encode(t))).filter((d) => fs.existsSync(d));
}

// Rebuilds the digest of every transcript that has no digest, a digest from older rules, or new activity
// since its digest. Newest transcripts first. `budgetMs` stops it early; the next call carries on.
export function refreshDigests(vault, project, { budgetMs = null, skipSession = null, claudeRoot: root } = {}) {
  const since = lastRetro(vault, project);
  const sinceMs = since ? Date.parse(since) : 0;
  const todo = [];
  for (const dir of transcriptDirs(vault, project, root)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const sid = name.slice(0, -6);
      if (sid === skipSession) continue;
      const file = path.join(dir, name);
      let mtime;
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        mtime = st.mtimeMs;
      } catch {
        continue;
      }
      if (mtime <= sinceMs) continue;
      const stored = digestFile(vault, project, sid);
      let current = null;
      if (stored) {
        try {
          current = JSON.parse(fs.readFileSync(stored, "utf8"));
        } catch {}
      }
      if (current && !isOldDigest(current) && mtime <= Date.parse(current.ended ?? "") + 2000) continue;
      todo.push({ file, sid, mtime, stored });
    }
  }
  todo.sort((a, b) => b.mtime - a.mtime);
  const start = Date.now();
  let rebuilt = 0;
  let remaining = todo.length;
  for (const t of todo) {
    if (budgetMs != null && Date.now() - start >= budgetMs) break;
    remaining--;
    try {
      const d = buildDigest(fs.readFileSync(t.file, "utf8"));
      d.session_id ??= t.sid;
      if (d.human_turns > 0) {
        saveDigest(vault, project, d, t.stored);
        rebuilt++;
      }
    } catch {}
  }
  return { rebuilt, remaining };
}
