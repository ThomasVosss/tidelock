// A small PDF writer with no dependencies, for the printable documents: A4 pages, the standard
// Helvetica and Courier fonts (no font files to embed), filled boxes, lines, wrapped text and
// clickable links. It runs the same in the browser and in Node and sends nothing anywhere.

const W = 595.28, H = 841.89; // A4 in points

// Glyph widths (per 1000 em) of the standard fonts for ASCII 32..126; other characters use 556.
const HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
const HELVB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
const FONTS = { regular: "F1", bold: "F2", mono: "F3" };

// The few non-ASCII characters the documents use, in WinAnsi; anything else becomes "?".
const WINANSI = { "·": 0xb7, "–": 0x96, "—": 0x97, "’": 0x92, "‘": 0x91, "“": 0x93, "”": 0x94, "•": 0x95, "…": 0x85, "→": null, "×": 0xd7, "é": 0xe9, "è": 0xe8, "à": 0xe0, "ò": 0xf2, "ù": 0xf9, "ì": 0xec };

function toAnsi(s) {
  let out = "";
  for (const ch of String(s ?? "")) {
    const c = ch.codePointAt(0);
    if (c >= 32 && c < 127) out += ch;
    else if (ch === "→") out += "->";
    else if (WINANSI[ch]) out += String.fromCharCode(WINANSI[ch]);
    else if (ch === "\n" || ch === "\t") out += " ";
    else out += "?";
  }
  return out;
}

const escPdf = (s) => s.replace(/[\\()]/g, (c) => "\\" + c);

export function textWidth(s, font, size) {
  const a = toAnsi(s);
  if (font === "mono") return a.length * 600 * size / 1000;
  const t = font === "bold" ? HELVB : HELV;
  let w = 0;
  for (let i = 0; i < a.length; i++) {
    const c = a.charCodeAt(i);
    w += c >= 32 && c <= 126 ? t[c - 32] : 556;
  }
  return w * size / 1000;
}

/** Splits text into lines no wider than `width`: at spaces, and inside long words (hashes, addresses). */
export function wrap(s, font, size, width) {
  const lines = [];
  for (const para of String(s ?? "").split("\n")) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const cand = line ? `${line} ${word}` : word;
      if (textWidth(cand, font, size) <= width) { line = cand; continue; }
      if (line) lines.push(line);
      line = "";
      // Split a word wider than a line: one pass over its characters (linear in its length).
      let w = word;
      for (;;) {
        let n = 0, acc = 0, fits = true;
        for (const ch of w) {
          const cw = textWidth(ch, font, size);
          if (acc + cw > width && n > 0) { fits = false; break; }
          acc += cw;
          n += ch.length;
        }
        if (fits) break;
        lines.push(w.slice(0, n));
        w = w.slice(n);
      }
      line = w;
    }
    lines.push(line);
  }
  return lines;
}

const rgb = (hex) => {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => (v / 255).toFixed(3)).join(" ");
};

export class PdfDoc {
  static helpers = { wrap: (...a) => wrap(...a), textWidth: (...a) => textWidth(...a) };
  constructor({ title = "", margin = 50 } = {}) {
    this.title = title;
    this.margin = margin;
    this.pages = [];
    this.width = W;
    this.height = H;
    this.addPage();
  }

  addPage() {
    this.page = { ops: [], links: [] };
    this.pages.push(this.page);
    this.y = H - this.margin;
    return this;
  }

  /** Starts a new page when fewer than `h` points are left. */
  need(h) {
    if (this.y - h < this.margin + 20) this.addPage();
    return this;
  }

  text(x, y, s, { font = "regular", size = 10, color = "#111111" } = {}) {
    this.page.ops.push(`BT /${FONTS[font]} ${size} Tf ${rgb(color)} rg ${x.toFixed(2)} ${y.toFixed(2)} Td (${escPdf(toAnsi(s))}) Tj ET`);
    return this;
  }

  rect(x, y, w, h, { fill = null, stroke = null, lineWidth = 0.6 } = {}) {
    const op = fill && stroke ? "B" : fill ? "f" : "S";
    this.page.ops.push(`${fill ? `${rgb(fill)} rg ` : ""}${stroke ? `${rgb(stroke)} RG ${lineWidth} w ` : ""}${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
    return this;
  }

  line(x1, y1, x2, y2, { color = "#dddddd", lineWidth = 0.6 } = {}) {
    this.page.ops.push(`${rgb(color)} RG ${lineWidth} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
    return this;
  }

  link(x, y, w, h, uri) {
    if (uri && /^https?:\/\//.test(uri)) this.page.links.push({ x, y, w, h, uri });
    return this;
  }

  /** Writes wrapped text at the cursor and moves it down; returns the height used. */
  para(s, { x = this.margin, width = W - 2 * this.margin, font = "regular", size = 10, color = "#111111", leading = 1.45, uri = null } = {}) {
    const lines = wrap(s, font, size, width);
    const lh = size * leading;
    for (const l of lines) {
      this.need(lh);
      this.y -= lh;
      this.text(x, this.y + size * 0.25, l, { font, size, color });
      if (uri) this.link(x, this.y, Math.min(width, textWidth(l, font, size)), lh, uri);
    }
    return lines.length * lh;
  }

  gap(h) { this.y -= h; return this; }

  /** Serializes the document to bytes. */
  bytes() {
    const objs = [];
    const add = (s) => { objs.push(s); return objs.length; };
    const catalog = add(null), pagesId = add(null);
    const f1 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    const f2 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    const f3 = add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
    const kids = [];
    const total = this.pages.length;
    this.pages.forEach((p, i) => {
      const footer = `BT /F1 8 Tf 0.45 0.45 0.45 rg ${this.margin} 28 Td (${escPdf(toAnsi(`${this.title}  ·  page ${i + 1} of ${total}`))}) Tj ET`;
      const content = [...p.ops, footer].join("\n");
      const cid = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
      const annots = p.links.map((l) => add(`<< /Type /Annot /Subtype /Link /Rect [${l.x.toFixed(2)} ${l.y.toFixed(2)} ${(l.x + l.w).toFixed(2)} ${(l.y + l.h).toFixed(2)}] /Border [0 0 0] /A << /S /URI /URI (${escPdf(toAnsi(l.uri))}) >> >>`));
      kids.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /F3 ${f3} 0 R >> >> /Contents ${cid} 0 R${annots.length ? ` /Annots [${annots.map((a) => `${a} 0 R`).join(" ")}]` : ""} >>`));
    });
    objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objs[pagesId - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
    const info = add(`<< /Title (${escPdf(toAnsi(this.title))}) /Producer (Tidelock) >>`);
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets = [];
    objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xref = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
    return bytes;
  }
}
