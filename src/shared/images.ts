/**
 * REQ-10: image helpers shared by the extension host and webview.
 */

export const RASTER_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** Max image bytes sent to a model (most providers reject >5MB per image). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function imageMimeFromPath(filePath: string): string | undefined {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
  return RASTER_IMAGE_MIME[ext];
}

export function isSvgPath(filePath: string): boolean {
  return /\.svg$/i.test(filePath);
}

const NON_VISION_PATTERNS: RegExp[] = [
  /deepseek-(chat|coder|reasoner|r1|v2|v3)/i,
  /gpt-3\.5/i,
  /\bo1-mini\b/i,
  /\bo3-mini\b/i,
  /codestral|mistral-(small|medium|large|tiny|nemo)(?!.*pixtral)/i,
  /qwen.*coder|qwq/i,
  /llama-?[23](?!.*vision)/i,
  /text-|embedding|whisper|tts/i,
];

/**
 * Heuristic vision capability: modern Claude, GPT-4o/4.1/5, o3/o4, Gemini, Grok vision, Qwen-VL,
 * Pixtral, Llama vision, etc. accept images; known text-only families are excluded.
 */
export function inferSupportsVision(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (NON_VISION_PATTERNS.some((re) => re.test(id))) return false;
  if (/vision|vl\b|-vl-|pixtral|llava|gemini|claude-(3|sonnet|opus|haiku)|claude-.*-4|gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|\bo[34]\b|o4-mini|grok-.*(vision|4)|glm-4v|kimi.*vision/.test(id)) {
    return true;
  }
  // Unknown models: assume vision so attachments are not silently dropped (the API will reject otherwise)
  return !/gpt-4(?!o|\.1|-turbo)/.test(id);
}

/** Reads pixel dimensions from PNG / JPEG / GIF / WebP headers (no decoding). */
export function imageDimensions(buf: Uint8Array): { width: number; height: number } | undefined {
  const u32be = (o: number) => ((buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3]) >>> 0;
  const u16be = (o: number) => (buf[o] << 8) | buf[o + 1];
  const u16le = (o: number) => buf[o] | (buf[o + 1] << 8);
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: u32be(16), height: u32be(20) };
  }
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: u16le(6), height: u16le(8) };
  }
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
    if (chunk === 'VP8X') {
      return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)) };
    }
    if (chunk === 'VP8 ') {
      return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    }
    if (chunk === 'VP8L') {
      const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
      return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2;
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) {
        o++;
        continue;
      }
      const marker = buf[o + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: u16be(o + 5), width: u16be(o + 7) };
      }
      o += 2 + u16be(o + 2);
    }
  }
  return undefined;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
