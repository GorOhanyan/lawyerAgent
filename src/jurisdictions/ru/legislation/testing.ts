/** Synthetic К+/Гарант-like exports for tests (no real sample exists yet). Not imported by app code. */
import { crc32 } from "node:zlib";

export interface FixtureOpts {
  /** "(ред. от dd.mm.yyyy)" in the header. */
  editedAt: string;
  /** Text of item 2 of part 1 of article 26 (changes between editions). */
  item2: string;
  /** К+-style chrome lines. */
  chrome?: boolean;
}

export function syntheticActLines(o: FixtureOpts): string[] {
  return [
    ...(o.chrome ? ["Документ предоставлен КонсультантПлюс", "www.consultant.ru", "Дата сохранения: 01.02.2024"] : []),
    `Федеральный закон от 13.07.2015 N 218-ФЗ (ред. от ${o.editedAt}) «О тестовой регистрации объектов»`,
    "Глава 1. Общие положения",
    "Статья 25. Основания",
    "Регистрация проводится на основании заявления. (в ред. Федерального закона от 03.08.2018 N 340-ФЗ)",
    "Статья 26. Основания для приостановления",
    "1. Государственная регистрация приостанавливается по следующим основаниям:",
    "1) границы земельного участка пересекают границы другого участка;",
    `2) ${o.item2}`,
    "(п. 2 в ред. Федерального закона от 01.01.2020 N 1-ФЗ)",
    "2. Приостановление не может превышать три месяца.",
    "Глава 2. Заключительные положения",
    "Статья 27. Вступление в силу",
    "Настоящий Федеральный закон вступает в силу с 1 января 2017 года.",
  ];
}

export function plenumLines(): string[] {
  return [
    "Постановление Пленума Верховного Суда Российской Федерации от 23.06.2015 N 25",
    "«О применении судами некоторых положений раздела I части первой Гражданского кодекса»",
    "1. Суды должны учитывать следующее.",
    "а) первое правило;",
    "2. Второй пункт постановления.",
  ];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function toHtml(lines: string[], charset = "utf-8"): string {
  return `<html><head><meta charset="${charset}"><title>x</title></head><body>${lines.map((l) => `<p>${esc(l)}</p>`).join("\n")}</body></html>`;
}

export function toTxt(lines: string[]): string {
  return lines.join("\r\n");
}

/** Cyrillic as cp1251 \'xx escapes, everything else non-ASCII as \uN?. */
export function toRtf(lines: string[]): string {
  const enc = (s: string) =>
    [...s]
      .map((ch) => {
        const c = ch.charCodeAt(0);
        if (c < 128) return ch === "\\" || ch === "{" || ch === "}" ? `\\${ch}` : ch;
        if (c >= 0x410 && c <= 0x44f) return `\\'${(c - 0x410 + 0xc0).toString(16)}`;
        return `\\u${c}?`;
      })
      .join("");
  return `{\\rtf1\\ansi\\ansicpg1251\\deff0{\\fonttbl{\\f0\\fcharset204 Arial;}}\\f0\\fs20 ${lines.map((l) => `${enc(l)}\\par`).join("\n")}}`;
}

/** Minimal DOCX (stored zip) readable by mammoth. */
export function toDocx(lines: string[]): Buffer {
  const files: Array<[string, string]> = [
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${lines.map((l) => `<w:p><w:r><w:t xml:space="preserve">${esc(l)}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`],
  ];
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const n = Buffer.from(name);
    const data = Buffer.from(content);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
