/**
 * Read a project file as text. A Word document (.docx) is a zip holding word/document.xml;
 * it is read one paragraph per line, as if tracked changes were accepted. No dependencies.
 */
import { readFile } from "fs/promises";
import { inflateRawSync } from "zlib";

const MAX_XML = 50 * 1024 * 1024;

export async function readText(abs: string): Promise<string> {
  if (!/\.docx$/i.test(abs)) return readFile(abs, "utf-8");
  const xml = unzipOne(await readFile(abs), "word/document.xml");
  if (xml === null) throw new Error("not a readable Word document");
  return docxText(xml);
}

function unzipOne(buf: Buffer, name: string): string | null {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) return null;
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0 && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; i--) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28), skip = buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    if (buf.toString("utf-8", at + 46, at + 46 + nameLen) === name) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data.toString("utf-8");
      return method === 8 ? inflateRawSync(data, { maxOutputLength: MAX_XML }).toString("utf-8") : null;
    }
    at += 46 + nameLen + skip;
  }
  return null;
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(+n)).replace(/&#x([\da-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");

function docxText(xml: string): string {
  const live = xml.replace(/<w:(del|moveFrom)\b[^>]*(?<!\/)>[\s\S]*?<\/w:\1>/g, "");
  let out = "";
  for (const m of live.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<w:noBreakHyphen\/>|<\/w:p>/g)) {
    if (m[1] !== undefined) out += unescape(m[1]);
    else if (m[2] === "tab") out += " ";
    else if (m[2]) out += "\n";
    else out += m[0].startsWith("</") ? "\n" : "-";
  }
  return out;
}
