// Flat YAML-subset frontmatter: `key: value` and `key: [a, b]`. No nesting.
const RE = /^---\n([\s\S]*?)\n---\n?/;

// A " #" starts a comment only outside quotes.
function commentAt(value) {
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === " " && value[i + 1] === "#") return i;
  }
  return -1;
}

// Splits `a, "b, c", d` at the commas outside quotes. A quoted item is read as JSON, so commas and quotes survive.
function splitItems(inner) {
  const items = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"') cur += inner[++i] ?? "";
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      items.push(cur);
      cur = "";
    } else cur += ch;
  }
  items.push(cur);
  return items.map((raw) => {
    const v = raw.trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length > 1) {
      try {
        return JSON.parse(v);
      } catch {
        // not valid JSON: fall through to the plain strip
      }
    }
    return v.replace(/^["']|["']$/g, "");
  });
}

export function parse(text) {
  text = text.replace(/\r\n?/g, "\n");
  const m = RE.exec(text);
  if (!m) return null;
  const data = {};
  for (const raw of m[1].split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    const c = commentAt(value);
    if (c !== -1) value = value.slice(0, c).trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      data[key] = inner ? splitItems(inner) : [];
    } else {
      data[key] = value.replace(/^["']|["']$/g, "");
    }
  }
  return { data, body: text.slice(m[0].length) };
}

const PLAIN = /^[\w./@:-]+$/;

function fmt(value) {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
  const s = String(value);
  return PLAIN.test(s) ? s : JSON.stringify(s);
}

const ORDER = ["id", "type", "project", "stack", "status", "depends_on"];

export function stringify(data, body) {
  const keys = [...ORDER.filter((k) => k in data), ...Object.keys(data).filter((k) => !ORDER.includes(k))];
  const lines = keys.map((k) => `${k}: ${fmt(data[k])}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}
