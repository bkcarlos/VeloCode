import * as zlib from 'node:zlib';

export interface PdfExtractResult {
  totalPages: number;
  selectedPages: number[];
  pages: Array<{ pageNumber: number; text: string }>;
  outline: string[];
}

export function isPdfPath(filePath: string): boolean {
  return /\.pdf$/i.test(filePath);
}

/**
 * Parses a page specification such as `"1-5"`, `"3"`, `"1,3-5,8"` into sorted unique 1-based page numbers.
 */
export function parsePageRange(spec: string | undefined, totalPages: number): number[] {
  const maxPage = Math.max(1, totalPages);
  if (!spec || !spec.trim()) {
    const cap = Math.min(maxPage, 10);
    return Array.from({ length: cap }, (_, i) => i + 1);
  }
  const pages = new Set<number>();
  for (const part of spec.split(/[,;\s]+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(clean);
    if (range) {
      const a = Math.max(1, Math.min(maxPage, Number(range[1])));
      const b = Math.max(1, Math.min(maxPage, Number(range[2])));
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let p = lo; p <= hi; p++) pages.add(p);
      continue;
    }
    const single = /^(\d+)$/.exec(clean);
    if (single) {
      const n = Number(single[1]);
      if (n >= 1 && n <= maxPage) pages.add(n);
    }
  }
  if (pages.size === 0) {
    return Array.from({ length: Math.min(maxPage, 10) }, (_, i) => i + 1);
  }
  return Array.from(pages).sort((a, b) => a - b);
}

interface PdfObject {
  id: number;
  dict: string;
  stream?: Buffer;
}

function parsePdfObjects(buf: Buffer): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const latin1 = buf.toString('latin1');
  const objHeaderRe = /(?:^|[\r\n])(\d+)\s+\d+\s+obj\b/g;
  let match: RegExpExecArray | null;

  while ((match = objHeaderRe.exec(latin1)) !== null) {
    const id = Number(match[1]);
    const bodyStart = match.index + match[0].length;
    const endObjIdx = latin1.indexOf('endobj', bodyStart);
    if (endObjIdx < 0) continue;

    const bodyLatin1 = latin1.slice(bodyStart, endObjIdx);
    const streamIdx = bodyLatin1.indexOf('stream');
    if (streamIdx >= 0) {
      const dict = bodyLatin1.slice(0, streamIdx).trim();
      let dataOffset = bodyStart + streamIdx + 'stream'.length;
      if (buf[dataOffset] === 0x0d && buf[dataOffset + 1] === 0x0a) dataOffset += 2;
      else if (buf[dataOffset] === 0x0a || buf[dataOffset] === 0x0d) dataOffset += 1;

      const endStreamRel = bodyLatin1.lastIndexOf('endstream');
      const dataEnd =
        endStreamRel > streamIdx
          ? bodyStart + endStreamRel
          : endObjIdx;
      let streamBuf = buf.subarray(dataOffset, Math.max(dataOffset, dataEnd));
      // Trim trailing EOL before endstream
      if (streamBuf.length > 0 && streamBuf[streamBuf.length - 1] === 0x0a) {
        streamBuf = streamBuf.subarray(0, streamBuf.length - 1);
      }
      if (streamBuf.length > 0 && streamBuf[streamBuf.length - 1] === 0x0d) {
        streamBuf = streamBuf.subarray(0, streamBuf.length - 1);
      }
      objects.set(id, { id, dict, stream: streamBuf });
    } else {
      objects.set(id, { id, dict: bodyLatin1.trim() });
    }
    objHeaderRe.lastIndex = endObjIdx + 6;
  }

  return objects;
}

function decodePdfStream(obj: PdfObject): Buffer {
  if (!obj.stream) return Buffer.alloc(0);
  if (/\/FlateDecode\b/.test(obj.dict)) {
    try {
      return zlib.inflateSync(obj.stream);
    } catch {
      try {
        return zlib.inflateRawSync(obj.stream);
      } catch {
        return obj.stream;
      }
    }
  }
  return obj.stream;
}

function decodePdfLiteralString(raw: string): string {
  // Handle UTF-16BE BOM (\xFE\xFF)
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') {
        bytes.push(0x0a);
        i++;
      } else if (next === 'r') {
        bytes.push(0x0d);
        i++;
      } else if (next === 't') {
        bytes.push(0x09);
        i++;
      } else if (next === 'b') {
        bytes.push(0x08);
        i++;
      } else if (next === 'f') {
        bytes.push(0x0c);
        i++;
      } else if (next === '(' || next === ')' || next === '\\') {
        bytes.push(next.charCodeAt(0));
        i++;
      } else if (next === '\r' || next === '\n') {
        // Line continuation
        if (next === '\r' && raw[i + 2] === '\n') i += 2;
        else i++;
      } else if (/[0-7]/.test(next)) {
        let oct = next;
        if (/[0-7]/.test(raw[i + 2] ?? '')) oct += raw[i + 2];
        if (oct.length === 2 && /[0-7]/.test(raw[i + 3] ?? '')) oct += raw[i + 3];
        bytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
      } else {
        bytes.push(next.charCodeAt(0));
        i++;
      }
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }

  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

function decodePdfHexString(hex: string, cmap?: Map<string, string>): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) then 2-hex-digit mapping
    let out = '';
    let matchedAny = false;
    let i = 0;
    while (i < padded.length) {
      const k4 = padded.slice(i, i + 4).toUpperCase();
      if (k4.length === 4 && cmap.has(k4)) {
        out += cmap.get(k4)!;
        matchedAny = true;
        i += 4;
        continue;
      }
      const k2 = padded.slice(i, i + 2).toUpperCase();
      if (cmap.has(k2)) {
        out += cmap.get(k2)!;
        matchedAny = true;
        i += 2;
        continue;
      }
      const byte = parseInt(k2, 16);
      if (byte >= 32 && byte < 127) out += String.fromCharCode(byte);
      i += 2;
    }
    if (matchedAny) return out;
  }

  const buf = Buffer.from(padded, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return out;
  }
  return buf.toString('latin1');
}

function hexToUnicode(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (!clean || clean.length % 2 !== 0) return '';
  let out = '';
  if (clean.length >= 4 && clean.length % 4 === 0) {
    for (let i = 0; i < clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  return Buffer.from(clean, 'hex').toString('latin1');
}

function buildCombinedToUnicodeCmap(objects: Map<number, PdfObject>): Map<string, string> {
  const cmap = new Map<string, string>();
  for (const obj of objects.values()) {
    if (!obj.stream) continue;
    const text = decodePdfStream(obj).toString('latin1');
    if (!text.includes('beginbfchar') && !text.includes('beginbfrange')) continue;

    const bfcharBlocks = text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g);
    for (const block of bfcharBlocks) {
      for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
        cmap.set(m[1].toUpperCase(), hexToUnicode(m[2]));
      }
    }

    const bfrangeBlocks = text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g);
    for (const block of bfrangeBlocks) {
      for (const m of block[1].matchAll(
        /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
      )) {
        const start = parseInt(m[1], 16);
        const end = parseInt(m[2], 16);
        let dst = parseInt(m[3], 16);
        const width = m[1].length;
        const count = Math.min(256, Math.max(0, end - start + 1));
        for (let k = 0; k < count; k++) {
          const key = (start + k).toString(16).toUpperCase().padStart(width, '0');
          cmap.set(key, String.fromCharCode(dst + k));
        }
      }
    }
  }
  return cmap;
}

function extractTextFromContentStream(streamText: string, cmap: Map<string, string>): string {
  const out: string[] = [];
  let inText = false;
  let i = 0;
  const len = streamText.length;

  const readLiteral = (): string => {
    // Assumes streamText[i] === '('
    i++;
    let depth = 1;
    let acc = '';
    while (i < len && depth > 0) {
      const ch = streamText[i];
      if (ch === '\\' && i + 1 < len) {
        acc += ch + streamText[i + 1];
        i += 2;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      acc += ch;
      i++;
    }
    return decodePdfLiteralString(acc);
  };

  const readHex = (): string => {
    // Assumes streamText[i] === '<' and streamText[i+1] !== '<'
    i++;
    let acc = '';
    while (i < len && streamText[i] !== '>') {
      acc += streamText[i];
      i++;
    }
    if (i < len && streamText[i] === '>') i++;
    return decodePdfHexString(acc, cmap);
  };

  const pendingStrings: string[] = [];

  while (i < len) {
    const ch = streamText[i];
    if (ch === '%') {
      while (i < len && streamText[i] !== '\n' && streamText[i] !== '\r') i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      pendingStrings.push(readLiteral());
      continue;
    }
    if (ch === '<' && streamText[i + 1] !== '<') {
      pendingStrings.push(readHex());
      continue;
    }
    if (ch === '[') {
      i++;
      const arrParts: string[] = [];
      while (i < len && streamText[i] !== ']') {
        if (streamText[i] === '(') {
          arrParts.push(readLiteral());
        } else if (streamText[i] === '<' && streamText[i + 1] !== '<') {
          arrParts.push(readHex());
        } else if (/[-\d.]/.test(streamText[i])) {
          let numStr = '';
          while (i < len && /[-\d.]/.test(streamText[i])) {
            numStr += streamText[i++];
          }
          const kerning = Number(numStr);
          if (Number.isFinite(kerning) && kerning <= -120) {
            arrParts.push(' ');
          }
        } else {
          i++;
        }
      }
      if (i < len && streamText[i] === ']') i++;
      pendingStrings.push(arrParts.join(''));
      continue;
    }

    // Read token / operator
    let tok = '';
    while (i < len && !/[\s()<>[\]{}/%]/.test(streamText[i])) {
      tok += streamText[i++];
    }
    if (!tok) {
      i++;
      continue;
    }

    if (tok === 'BT') {
      inText = true;
      pendingStrings.length = 0;
    } else if (tok === 'ET') {
      inText = false;
      out.push('\n');
      pendingStrings.length = 0;
    } else if (inText && (tok === 'Tj' || tok === 'TJ')) {
      if (pendingStrings.length > 0) {
        out.push(pendingStrings.join(''));
        pendingStrings.length = 0;
      }
    } else if (inText && (tok === "'" || tok === '"')) {
      out.push('\n');
      if (pendingStrings.length > 0) {
        out.push(pendingStrings.join(''));
        pendingStrings.length = 0;
      }
    } else if (inText && (tok === 'T*' || tok === 'Td' || tok === 'TD')) {
      out.push('\n');
      pendingStrings.length = 0;
    }
  }

  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function collectPageObjectIds(objects: Map<number, PdfObject>): number[] {
  // Prefer traversing /Pages -> /Kids tree to preserve exact page order
  const visited = new Set<number>();
  const ordered: number[] = [];

  const visit = (id: number) => {
    if (visited.has(id)) return;
    visited.add(id);
    const obj = objects.get(id);
    if (!obj) return;
    if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
      const kidsMatch = /\/Kids\s*\[([\s\S]*?)\]/.exec(obj.dict);
      if (kidsMatch) {
        for (const m of kidsMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
          visit(Number(m[1]));
        }
      }
    } else if (/\/Type\s*\/Page\b/.test(obj.dict)) {
      ordered.push(id);
    }
  };

  // Find root /Pages object (one without /Parent or referenced by /Catalog)
  let rootPagesId: number | undefined;
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(obj.dict)) {
      const m = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(obj.dict);
      if (m) {
        rootPagesId = Number(m[1]);
        break;
      }
    }
  }
  if (rootPagesId !== undefined) {
    visit(rootPagesId);
  }
  if (ordered.length > 0) return ordered;

  // Fallback: scan objects in numeric order for /Type /Page (not /Pages)
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) {
      ordered.push(obj.id);
    }
  }
  return ordered;
}

function extractOutlineTitles(objects: Map<number, PdfObject>): string[] {
  const titles: string[] = [];
  for (const obj of objects.values()) {
    if (!/\/Title\s*(\(|<)/.test(obj.dict)) continue;
    // Heuristic: outline items usually have /Parent and (/Dest or /A or /First)
    if (!/\/(Parent|Dest|Next|Prev|First|A)\b/.test(obj.dict)) continue;
    const lit = /\/Title\s*\(([^)]{1,200})\)/.exec(obj.dict);
    if (lit) {
      const title = decodePdfLiteralString(lit[1]).trim();
      if (title) titles.push(title);
      continue;
    }
    const hex = /\/Title\s*<([0-9a-fA-F\s]{2,400})>/.exec(obj.dict);
    if (hex) {
      const title = decodePdfHexString(hex[1]).trim();
      if (title) titles.push(title);
    }
  }
  return titles.slice(0, 60);
}

/**
 * Pure-TS PDF text & outline extractor (zero external binaries).
 * Supports uncompressed and FlateDecode PDF streams, ToUnicode CMaps, and page-range slicing.
 */
export function extractPdfText(buf: Buffer, pageRangeSpec?: string): PdfExtractResult {
  const objects = parsePdfObjects(buf);
  const pageIds = collectPageObjectIds(objects);
  const cmap = buildCombinedToUnicodeCmap(objects);
  const outline = extractOutlineTitles(objects);

  const totalPages = Math.max(1, pageIds.length);
  const selectedPages = parsePageRange(pageRangeSpec, totalPages);
  const pages: Array<{ pageNumber: number; text: string }> = [];

  if (pageIds.length > 0) {
    for (const pageNum of selectedPages) {
      const pageObj = objects.get(pageIds[pageNum - 1]);
      if (!pageObj) continue;

      const contentIds: number[] = [];
      const arrMatch = /\/Contents\s*\[([\s\S]*?)\]/.exec(pageObj.dict);
      if (arrMatch) {
        for (const m of arrMatch[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
          contentIds.push(Number(m[1]));
        }
      } else {
        const singleMatch = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageObj.dict);
        if (singleMatch) contentIds.push(Number(singleMatch[1]));
      }

      const chunks: string[] = [];
      for (const cid of contentIds) {
        const cObj = objects.get(cid);
        if (!cObj?.stream) continue;
        const decoded = decodePdfStream(cObj).toString('latin1');
        const text = extractTextFromContentStream(decoded, cmap);
        if (text) chunks.push(text);
      }
      pages.push({ pageNumber: pageNum, text: chunks.join('\n').trim() });
    }
  } else {
    // Fallback for linearized / compressed-object-stream PDFs: scan every stream for BT...ET blocks
    const fallbackChunks: string[] = [];
    for (const obj of objects.values()) {
      if (!obj.stream) continue;
      const decoded = decodePdfStream(obj).toString('latin1');
      if (decoded.includes('BT') && decoded.includes('ET')) {
        const text = extractTextFromContentStream(decoded, cmap);
        if (text) fallbackChunks.push(text);
      }
    }
    pages.push({ pageNumber: 1, text: fallbackChunks.join('\n\n').trim() });
  }

  return {
    totalPages,
    selectedPages,
    pages,
    outline,
  };
}
