/** Export file (RTF / DOCX / HTML / TXT) -> plain-text paragraphs. Format-agnostic; no law knowledge here. */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const SUPPORTED_EXTENSIONS = [".rtf", ".docx", ".html", ".htm", ".txt"] as const;

export async function readExportLines(file: string): Promise<string[]> {
  const ext = extname(file).toLowerCase();
  const buf = await readFile(file);
  switch (ext) {
    case ".rtf": return rtfToLines(buf.toString("latin1"));
    case ".docx": return docxToLines(buf);
    case ".html":
    case ".htm": return htmlToLines(buf);
    case ".txt": return decodeText(buf).split(/\r?\n/);
    default: throw new Error(`unsupported file type "${ext}"`);
  }
}

function decodeText(buf: Buffer): string {
  const utf8 = buf.toString("utf8");
  return utf8.includes("�") ? new TextDecoder("windows-1251").decode(buf) : utf8;
}

export async function docxToLines(buf: Buffer): Promise<string[]> {
  const mammoth = await import("mammoth");
  const { value } = await mammoth.extractRawText({ buffer: buf });
  return value.split(/\r?\n/);
}

export async function htmlToLines(buf: Buffer): Promise<string[]> {
  const { load } = await import("cheerio");
  const head = buf.subarray(0, 2048).toString("latin1");
  const html = /charset\s*=\s*["']?windows-1251/i.test(head) ? new TextDecoder("windows-1251").decode(buf) : buf.toString("utf8");
  const $ = load(html);
  $("script,style,head").remove();
  $("br").replaceWith("\n");
  $("p,div,li,h1,h2,h3,h4,h5,h6,tr,table,blockquote").each((_, el) => { $(el).append("\n"); });
  return $("body").text().split("\n");
}

export async function rtfToLines(rtf: string): Promise<string[]> {
  try {
    const mod = await import("rtf-parser");
    const parser = mod.default ?? mod;
    const doc = await new Promise<import("rtf-parser").RtfDocument>((resolve, reject) =>
      parser.string(rtf, (err, d) => (err ? reject(err) : resolve(d))),
    );
    const lines: string[] = [];
    const walk = (nodes: Array<import("rtf-parser").RtfNode | import("rtf-parser").RtfSpan>) => {
      for (const n of nodes) {
        if ("content" in n && n.content) {
          const nested = n.content.some((c) => "content" in c && c.content);
          if (nested) walk(n.content);
          else lines.push(n.content.map((c) => ("value" in c ? c.value : "")).join(""));
        } else if ("value" in n && n.value) lines.push(n.value);
      }
    };
    walk(doc.content);
    if (lines.some((l) => l.trim())) return lines;
  } catch {
    // rtf-parser throws on malformed font tables seen in real-world exports; use the tolerant fallback.
  }
  return rtfFallbackLines(rtf);
}

const SKIP_DESTINATIONS = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "header", "footer", "listtable", "listoverridetable", "rsidtbl", "generator"]);

/** Minimal tolerant RTF text extractor: \par, \'xx (cp1251), \uN, skips metadata groups. */
export function rtfFallbackLines(rtf: string): string[] {
  const dec = new TextDecoder("windows-1251");
  let out = "";
  const stack: boolean[] = []; // true = skipping
  let skip = false;
  let uc = 1;
  for (let i = 0; i < rtf.length; i++) {
    const c = rtf[i]!;
    if (c === "{") {
      stack.push(skip);
      if (rtf[i + 1] === "\\" && rtf[i + 2] === "*") skip = true;
    } else if (c === "}") {
      skip = stack.pop() ?? false;
    } else if (c === "\\") {
      const n = rtf[i + 1] ?? "";
      if (n === "'") {
        if (!skip) out += dec.decode(Buffer.from([parseInt(rtf.slice(i + 2, i + 4), 16)]));
        i += 3;
      } else if (/[a-zA-Z]/.test(n)) {
        const m = /^\\([a-zA-Z]+)(-?\d+)?\s?/.exec(rtf.slice(i, i + 40))!;
        i += m[0].length - 1;
        const word = m[1]!;
        if (SKIP_DESTINATIONS.has(word)) skip = true;
        else if (word === "uc") uc = Number(m[2] ?? 1);
        else if (word === "u" && !skip) {
          const code = Number(m[2]);
          out += String.fromCharCode(code < 0 ? code + 65536 : code);
          i += uc; // skip the ASCII fallback char(s)
        } else if ((word === "par" || word === "line" || word === "row") && !skip) out += "\n";
        else if (word === "tab" && !skip) out += " ";
      } else {
        if (n === "\\" || n === "{" || n === "}") { if (!skip) out += n; }
        i += 1;
      }
    } else if (!skip && c !== "\r" && c !== "\n") out += c;
  }
  return out.split("\n");
}
