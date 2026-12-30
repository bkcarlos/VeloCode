import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { markdownImage } from '../extension/ide/markdownImage.js';
import type { ToolCallState } from '../shared/types.js';
import { MAX_IMAGE_BYTES } from '../shared/images.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
let dir: string, root: string, qr: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vc-markdown-'));
  root = path.join(dir, 'workspace');
  qr = path.join(dir, 'qr.png');
  await fs.mkdir(root);
  await fs.writeFile(qr, png);
});
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it('allows relative and absolute workspace images but not oversized or non-image files', async () => {
  const file = path.join(root, 'a.png');
  await fs.writeFile(file, png);
  expect(await markdownImage('a.png', [root], [])).toMatchObject({ width: 1, height: 1 });
  expect((await markdownImage(file, [root], []))?.dataUrl).toBe(`data:image/png;base64,${png.toString('base64')}`);
  await fs.truncate(file, MAX_IMAGE_BYTES + 1);
  expect(await markdownImage(file, [root], [])).toBeUndefined();
  await fs.writeFile(file, 'not a png');
  expect(await markdownImage(file, [root], [])).toBeUndefined();
});

it('rejects traversal and symlink escapes', async () => {
  await fs.symlink(qr, path.join(root, 'alias.png'));
  for (const file of ['../qr.png', 'alias.png', qr]) expect(await markdownImage(file, [root], [])).toBeUndefined();
});

it('allows only a matching successful Feishu QR output in temp', async () => {
  const tool: ToolCallState = {
    toolUseId: 'qr', toolName: 'Bash', startedAt: 0, status: 'completed',
    input: { command: `lark-cli auth qrcode https://example.com -o ${qr}` },
    resultPreview: JSON.stringify({ ok: true, file_path: await fs.realpath(qr) }),
  };
  expect((await markdownImage(qr, [root], [tool]))?.width).toBe(1);
  expect(await markdownImage(qr, [root], [{ ...tool, status: 'error' }])).toBeUndefined();
  expect(await markdownImage(qr, [root], [{ ...tool, input: { command: 'echo' } }])).toBeUndefined();
  expect(await markdownImage(qr, [root], [{ ...tool, resultPreview: '{}' }])).toBeUndefined();
});
