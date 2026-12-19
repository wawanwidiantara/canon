// Turns a freshly created spec's text into a valid active spec: every empty section gets a line.
export function activeSpecText(text) {
  let t = text.replace("status: draft", "status: active");
  for (const s of ["Goal", "Implementation Decisions", "Testing Decisions", "Non-goals"]) t = t.replace(new RegExp(`## ${s}\\n\\n<!--.*?-->`, "s"), `## ${s}\n\nx`);
  return t.replace(/## Behaviors\n\n<!--.*?-->/s, "## Behaviors\n\n- [ ] B1: x");
}
