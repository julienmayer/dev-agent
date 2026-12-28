const HIDDEN = new Set(["script", "style", "noscript", "template", "svg"]);
const BLOCKS = new Set(
  "address article aside blockquote br dd div dl dt footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table td th title tr ul".split(
    " ",
  ),
);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Texte lisible d'une page HTML. Parcours linéaire : une page hostile ne peut pas le bloquer. */
export function htmlToText(html: string): string {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let position = 0;
  while (position < html.length) {
    const open = html.indexOf("<", position);
    if (open < 0) break;
    parts.push(html.slice(position, open));
    const { text, end } = readTag(html, lower, open);
    parts.push(text);
    position = end;
  }
  parts.push(html.slice(position));
  return tidy(decodeEntities(parts.join("")));
}

interface TagReading {
  text: string;
  end: number;
}

function readTag(html: string, lower: string, open: number): TagReading {
  if (html.startsWith("<!--", open)) return { text: "", end: after(html, "-->", open) };
  const name = /^<\/?([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 20))?.[1];
  if (!name) return { text: "<", end: open + 1 };
  const end = after(html, ">", open);
  if (HIDDEN.has(name) && html[open + 1] !== "/") {
    return { text: "", end: after(html, ">", after(lower, `</${name}`, end)) };
  }
  return { text: BLOCKS.has(name) ? "\n" : "", end };
}

function after(text: string, mark: string, from: number): number {
  const index = text.indexOf(mark, from);
  return index < 0 ? text.length : index + mark.length;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (entity, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? entity;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

const tidy = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
