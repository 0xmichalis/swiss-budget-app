/**
 * Minimal read-only XLSX reader.
 *
 * An .xlsx file is a ZIP archive of XML parts. Rather than take a dependency
 * for this, we unzip with Node's built-in `zlib` and pull out the two parts we
 * need: the shared-string table and the worksheet cells.
 *
 * Why not a library: SheetJS's npm build is pinned to a release with known
 * prototype-pollution/ReDoS advisories, and ExcelJS is a large dependency tree
 * for what amounts to reading a flat grid. This handles the narrow case —
 * exporter-produced, deflate-compressed, non-encrypted xlsx — and throws
 * clearly on anything outside it rather than guessing.
 *
 * Not supported (throws): ZIP64, encryption, compression methods other than
 * store/deflate. Dates are returned as raw serial numbers; callers that need
 * real dates should prefer a text timestamp column.
 */
import { inflateRawSync } from 'zlib';

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;

// A 15-column ether.fi statement with five bookings a day fits ten years of
// history. Allow extra columns and ~100 bytes of XML per populated cell.
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 64;
const MAX_XML_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 256; // The statement needs a handful of sheets and their metadata.

/** Index the archive once. Only inflate XML parts requested by the reader. */
function openZip(buf: Buffer) {
  // The end-of-central-directory record is at the tail, after an optional
  // comment — scan backwards for its signature.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 0xffff; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a valid XLSX file (no ZIP end-of-central-directory record)');

  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (offset === 0xffffffff) throw new Error('ZIP64 archives are not supported');

  if (entryCount > MAX_ENTRIES) throw new Error('Too many XLSX archive entries');
  const entries = new Map<string, { offset: number; size: number }>();

  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > eocd || buf.readUInt32LE(offset) !== SIG_CENTRAL_DIR) {
      throw new Error('Invalid XLSX directory');
    }

    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    if (offset + 46 + nameLen > eocd) throw new Error('Invalid XLSX entry name');
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    // The compressed size may be omitted from the local header (ZIP data descriptor).
    entries.set(name, { offset: localOffset, size: buf.readUInt32LE(offset + 20) });

    offset += 46 + nameLen + extraLen + commentLen;
  }

  let remaining = MAX_XML_BYTES;
  return function readXml(name: string): string | undefined {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const { offset, size } = entry;
    if (offset + 30 > eocd || buf.readUInt32LE(offset) !== SIG_LOCAL_FILE) {
      throw new Error('Invalid XLSX local file header');
    }
    const method = buf.readUInt16LE(offset + 8);
    if (method !== 0 && method !== 8) throw new Error('Unsupported XLSX compression method');
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    if (start + size > eocd) throw new Error('Invalid XLSX entry size');
    if (!remaining || (method === 0 && size > remaining)) throw new Error('Expanded XLSX is too large');

    // Limit actual output inside zlib. Declared uncompressed sizes are untrusted.
    const raw = buf.subarray(start, start + size);
    const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: remaining });
    remaining -= data.length;
    return data.toString('utf8');
  };
}

/** Strip XML tags and decode the handful of entities Excel emits. */
function decodeXmlText(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    // Ampersand last, so a literal "&amp;lt;" doesn't become "<".
    .replace(/&amp;/g, '&');
}

/** Concatenate every <t> run inside a shared-string or inline-string element. */
function textRuns(xml: string): string {
  const out: string[] = [];
  const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t\s*\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) out.push(decodeXmlText(m[1] ?? ''));
  return out.join('');
}

/** Column letters ("A", "AB") → zero-based index, so gaps aren't silently closed up. */
function columnIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Parse the preferred worksheet or the first sheet if it was renamed.
 *
 * Cells are returned positionally — an empty cell is `null` and holes in the
 * row are preserved — so a header row can be zipped against data rows by index
 * without silently shifting columns.
 */
export function readXlsxSheet(buffer: Buffer, preferred: RegExp): Array<Array<string | null>> {
  const readXml = openZip(buffer);

  const workbookXml = readXml('xl/workbook.xml');
  if (!workbookXml) throw new Error('Not a valid XLSX file (missing xl/workbook.xml)');

  // Shared strings: most text cells are an index into this table.
  const shared: string[] = [];
  const sharedXml = readXml('xl/sharedStrings.xml');
  if (sharedXml) {
    const re = /<si>([\s\S]*?)<\/si>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sharedXml)) !== null) {
      if (shared.length >= MAX_ROWS * MAX_COLUMNS) throw new Error('Too many XLSX shared strings');
      shared.push(textRuns(m[1] ?? ''));
    }
  }

  // Sheet name → part path, resolved through the workbook relationships.
  const relsXml = readXml('xl/_rels/workbook.xml.rels') ?? '';
  const relTargets = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*\/?>/g)) {
    if (relTargets.size >= MAX_ENTRIES) throw new Error('Too many XLSX relationships');
    const tag = m[0];
    const id = tag.match(/Id="([^"]+)"/)?.[1];
    const target = tag.match(/Target="([^"]+)"/)?.[1];
    if (id && target) relTargets.set(id, target.replace(/^\/?xl\//, '').replace(/^\.\//, ''));
  }

  let selected: string | undefined;
  let sheetOrdinal = 0;

  for (const m of workbookXml.matchAll(/<sheet\b[^>]*\/?>/g)) {
    sheetOrdinal += 1;
    if (sheetOrdinal > MAX_ENTRIES) throw new Error('Too many XLSX worksheets');
    const tag = m[0];
    const name = decodeXmlText(tag.match(/name="([^"]*)"/)?.[1] ?? `Sheet${sheetOrdinal}`);
    const rid = tag.match(/r:id="([^"]+)"/)?.[1];

    const path =
      (rid && relTargets.get(rid) && `xl/${relTargets.get(rid)}`) ||
      `xl/worksheets/sheet${sheetOrdinal}.xml`;
    selected ??= path;
    if (preferred.test(name)) {
      selected = path;
      break;
    }
  }

  const sheet = selected && readXml(selected);
  if (!sheet) throw new Error('XLSX contained no readable worksheet');
  return parseSheet(sheet, shared);
}

function parseSheet(xml: string, shared: string[]): Array<Array<string | null>> {
  const rows: Array<Array<string | null>> = [];

  for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    if (rows.length >= MAX_ROWS) throw new Error('Too many XLSX rows');
    const rowXml = rowMatch[1] ?? '';
    const cells: Array<string | null> = [];

    for (const cellMatch of rowXml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1] ?? '';
      const body = cellMatch[2] ?? '';
      const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/t="([^"]+)"/)?.[1];

      // Honour the cell reference so blank columns keep their position.
      const idx = ref ? columnIndex(ref) : cells.length;
      if (idx >= MAX_COLUMNS) throw new Error('Too many XLSX columns');
      while (cells.length < idx) cells.push(null);

      let value: string | null = null;
      if (type === 'inlineStr') {
        value = textRuns(body);
      } else {
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        if (v !== undefined) {
          if (type === 's') {
            const i = Number(v);
            value = Number.isInteger(i) && shared[i] !== undefined ? shared[i]! : null;
          } else {
            value = decodeXmlText(v);
          }
        }
      }
      cells[idx] = value === '' ? null : value;
    }

    rows.push(cells);
  }

  return rows;
}
