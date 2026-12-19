// Prototype links: `prototypes:` entries in frontmatter. Each entry is one target, a URL or a path
// relative to the repo, optionally followed by a note: `https://x.example/p Figma, approved 2026-12-07`.
export const URL_RE = /^https?:\/\/\S+$/;
const PATH_RE = /^(?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]+$/;

export function splitEntry(entry) {
  const s = String(entry).trim();
  const i = s.search(/\s/);
  return i === -1 ? { target: s, note: "" } : { target: s.slice(0, i), note: s.slice(i).trim() };
}

export const isUrl = (target) => URL_RE.test(target);

// Why a target cannot be stored, or null. Shape only: nothing is fetched and no disk is read, so
// the same file passes on every device.
export function shapeProblem(target) {
  if (!target) return "is empty";
  if (isUrl(target)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return "is not an http or https URL";
  if (target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return "is an absolute path; use a URL or a path relative to the repo";
  if (target.startsWith("~")) return "starts with ~; use a URL or a path relative to the repo";
  if (target.split(/[\\/]/).includes("..")) return "goes up with ..; use a path inside the repo";
  if (!PATH_RE.test(target)) return "is neither an http(s) URL nor a repo path to a file";
  return null;
}
