const COMMENT_RE = /<!--[\s\S]*?-->/g;
const FENCE_RE = /```[\s\S]*?```/g;

export const stripComments = (s) => s.replace(COMMENT_RE, "");
export const stripFences = (s) => s.replace(FENCE_RE, "");

// Returns the text under `## name` up to the next `## ` heading, or null.
export function getSection(body, name) {
  const lines = body.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${name}`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

export const isBlank = (s) => stripComments(s).trim() === "";

// A done behavior carries a test link or a hand confirmation (`(manual: 2026-11-08)`), not both.
// An open behavior may end with `(by hand)`: a person must check it, so it awaits them.
const BEHAVIOR_RE = /^- \[([ x~])\] (B\d+): (.+?)(?: \((?:test: ([^)]+)|manual: ([^)]+)|(by hand))\))?\s*$/;
const STATE = { " ": "todo", "~": "doing", x: "done" };
const MARK = { todo: " ", doing: "~", done: "x" };

export function parseBehaviors(body) {
  const section = getSection(body, "Behaviors");
  if (section === null) return { items: [], bad: [] };
  const items = [];
  const bad = [];
  for (const line of stripComments(section).split("\n")) {
    if (!line.trim()) continue;
    const m = BEHAVIOR_RE.exec(line);
    if (m) items.push({ id: m[2], state: STATE[m[1]], text: m[3], test: m[4] ?? null, manual: m[5] ?? null, byHand: m[6] === "by hand" });
    else bad.push(line);
  }
  return { items, bad };
}

// Rewrites one behavior line. Throws if the behavior is missing.
// `test` or `manual` set on a line replaces the other; leaving the state of a done line drops a manual mark.
export function updateBehavior(body, bid, { state, test, manual }) {
  const lines = body.split("\n");
  const section = getSection(body, "Behaviors");
  if (section === null) throw new Error("no ## Behaviors section");
  let hit = false;
  const out = lines.map((line) => {
    const m = BEHAVIOR_RE.exec(line);
    if (!m || m[2] !== bid) return line;
    hit = true;
    const mark = state ? MARK[state] : m[1];
    let t = test ?? (manual ? null : m[4]);
    let h = manual ?? (test ? null : m[5]);
    if (state && state !== "done") h = null;
    const hand = m[6] && mark !== "x" && !t && !h;
    return `- [${mark}] ${bid}: ${m[3]}${t ? ` (test: ${t})` : h ? ` (manual: ${h})` : hand ? " (by hand)" : ""}`;
  });
  if (!hit) throw new Error(`behavior ${bid} not found`);
  return out.join("\n");
}

// Counts per state. An open behavior marked (by hand) is awaiting the user and is not in todo or doing.
export function behaviorCounts(items) {
  const open = items.filter((b) => b.state !== "done");
  const mine = open.filter((b) => !b.byHand);
  const doing = mine.filter((b) => b.state === "doing");
  return {
    done: items.filter((b) => b.state === "done").length,
    doneByHand: items.filter((b) => b.state === "done" && b.manual).length,
    doing: doing.length,
    doingNoTest: doing.filter((b) => !b.test).length,
    todo: mine.filter((b) => b.state === "todo").length,
    awaiting: open.length - mine.length,
  };
}

// One line of counts: `3 done, 4 doing (2 without a test), 5 todo, 2 awaiting you`.
export function formatCounts(c) {
  return `${c.done} done, ${c.doing} doing${c.doingNoTest ? ` (${c.doingNoTest} without a test)` : ""}, ${c.todo} todo${c.awaiting ? `, ${c.awaiting} awaiting you` : ""}${c.doneByHand ? ` (${c.doneByHand} done by hand)` : ""}`;
}
