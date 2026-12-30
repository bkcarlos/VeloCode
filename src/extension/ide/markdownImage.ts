import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { imageDimensions, imageMimeFromPath, MAX_IMAGE_BYTES } from '../../shared/images.js';
import type { ToolCallState } from '../../shared/types.js';

function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function qrOutput(tool: ToolCallState): string | undefined {
  if (tool.toolName !== 'Bash' || tool.status !== 'completed' || tool.isError ||
      !/^\s*lark-cli\s+auth\s+qrcode\s/.test(String(tool.input.command))) return;
  try {
    const result = JSON.parse(tool.resultPreview ?? '');
    if (result?.ok === true && typeof result.file_path === 'string' && path.isAbsolute(result.file_path)) {
      return path.resolve(result.file_path);
    }
  } catch { /* A truncated or non-JSON result cannot authorize a preview. */ }
}

export async function markdownImage(file: string, roots: string[], tools: Iterable<ToolCallState>) {
  const mime = imageMimeFromPath(file);
  if (!mime || !/\.(png|jpe?g|webp|gif)$/i.test(file) || file.includes('\0')) return;
  const absolute = path.isAbsolute(file);
  const candidates = absolute ? [path.resolve(file)] : roots.map(root => path.resolve(root, file));
  const workspace = await Promise.all(roots.map(root => fs.realpath(root).catch(() => undefined)));
  for (const candidate of candidates) {
    try {
      const real = await fs.realpath(candidate);
      if (!workspace.some(root => root && inside(root, real))) {
        if (!absolute || mime !== 'image/png') continue;
        const tempRoots = process.platform === 'win32' ? [os.tmpdir()] : [os.tmpdir(), '/tmp'];
        const dirs = await Promise.all(tempRoots.map(dir => fs.realpath(dir).catch(() => undefined)));
        if (!dirs.some(dir => dir && inside(dir, real))) continue;
        // lark-cli returns canonical paths (e.g. /private/tmp on macOS).
        let allowed = false;
        for (const tool of tools) {
          if (qrOutput(tool) === real) { allowed = true; break; }
        }
        if (!allowed) continue;
      }
      const stat = await fs.stat(real);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) continue;
      const bytes = await fs.readFile(real);
      const dims = imageDimensions(bytes);
      if (!dims?.width || !dims.height || bytes.length > MAX_IMAGE_BYTES) continue;
      return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, ...dims, bytes: bytes.length };
    } catch { /* Missing or unreadable: try the next workspace folder. */ }
  }
}
