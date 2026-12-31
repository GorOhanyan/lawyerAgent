import type { RtfDocument, RtfParagraph, RtfSpan } from "rtf-parser";
import { normalizeText } from "./text";
import type { DocumentFormat } from "./types";

export class ScanDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanDocumentError";
  }
}

const decoder = (label: string) => new TextDecoder(label, { fatal: false });

/** UTF-8 (with BOM) unless it is not valid UTF-8, then windows-1251 (typical for К+/Гарант text exports). */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return decoder("windows-1251").decode(bytes);
  }
}

/** Parses a document into stable plain text (see normalizeText). Quote offsets refer to this text. */
export async function parseDocument(input: { bytes: Uint8Array; format: DocumentFormat; ocr?: boolean }): Promise<string> {
  const { bytes, format } = input;
  let raw: string;
  switch (format) {
    case "txt":
      raw = decodeText(bytes);
      break;
    case "html":
      raw = await htmlToText(decodeHtml(bytes));
      break;
    case "docx":
      raw = await docxToText(bytes);
      break;
    case "rtf":
      raw = await rtfToText(bytes);
      break;
    case "pdf":
      raw = await pdfToText(bytes);
      break;
    default:
      throw new Error(`Unsupported document format: ${String(format)}`);
  }
  const text = normalizeText(raw);
  if (!text) {
    throw new ScanDocumentError(
      format === "pdf"
        ? "PDF has no text layer (scanned document); OCR is not supported yet"
        : `Document (${format}) contains no text`,
    );
  }
  return text;
}

/** HTML pages declare the charset in a meta tag; honour windows-1251 pages from legacy sites. */
function decodeHtml(bytes: Uint8Array): string {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const m = /charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  const cs = m?.[1]?.toLowerCase();
  if (cs && cs !== "utf-8" && cs !== "utf8") {
    try {
      return decoder(cs).decode(bytes);
    } catch {
      /* unknown label -> fall through */
    }
  }
  return decodeText(bytes);
}

const BLOCK = "p,div,section,article,tr,li,ul,ol,table,h1,h2,h3,h4,h5,h6,blockquote,pre,header,footer,br";

async function htmlToText(html: string): Promise<string> {
  const { load } = await import("cheerio");
  const $ = load(html);
  $("script,style,noscript,head,template").remove();
  $("br").replaceWith("\n");
  $("td,th").each((_, el) => {
    $(el).append(" ");
  });
  $(BLOCK).each((_, el) => {
    $(el).prepend("\n").append("\n");
  });
  return $("body").length ? $("body").text() : $.root().text();
}

async function docxToText(bytes: Uint8Array): Promise<string> {
  const mammoth = (await import("mammoth")).default;
  const { value } = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return value;
}

async function rtfToText(bytes: Uint8Array): Promise<string> {
  const { default: parse } = await import("rtf-parser");
  // rtf-parser decodes code pages itself; feed it a latin1 view so bytes survive untouched.
  const src = stripUnicodeFallbacks(new TextDecoder("latin1").decode(bytes));
  const doc = await new Promise<RtfDocument>((resolve, reject) => {
    parse.string(src, (err, d) => (err ? reject(err) : resolve(d)));
  });
  const flatten = (node: RtfParagraph | RtfSpan): string =>
    "value" in node ? node.value : node.content.map(flatten).join("");
  return doc.content.map(flatten).join("\n");
}

/**
 * rtf-parser emits the ANSI fallback that follows every `\uN` too (giving "Р?е?"). Drop the `\ucN` fallback
 * characters (default 1) so only the Unicode character remains.
 */
function stripUnicodeFallbacks(rtf: string): string {
  const uc = Number(/\\uc(\d+)/.exec(rtf)?.[1] ?? 1);
  if (uc !== 1) return rtf; // \uc0: no fallback; \ucN>1 is not produced by common writers
  return rtf.replace(/(\\u-?\d+) ?(?:\\'[0-9a-fA-F]{2}|[^\\{}])/g, "$1 ");
}

async function pdfToText(bytes: Uint8Array): Promise<string> {
  // Legacy build runs on plain Node (no canvas / worker needed for text extraction).
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableWorker: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  } as Parameters<typeof pdfjs.getDocument>[0]);
  const pdf = await task.promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      let line = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        line += item.str;
        line += item.hasEOL ? "\n" : "";
      }
      pages.push(line);
    }
    return pages.join("\n\n");
  } finally {
    await task.destroy();
  }
}
