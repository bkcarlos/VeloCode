import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAssistantMessageEventStream,
  Type,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: (_key: string, defaultValue: unknown) => defaultValue,
    }),
  },
}));

import type { ExtensionEventMessage } from '../shared/protocol.js';
import type { ChatMessage, ModelProfile, SessionDetail } from '../shared/types.js';
import { imageDimensions, inferSupportsVision } from '../shared/images.js';
import { AgentRunner } from '../extension/agent/AgentRunner.js';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';
import { createCodingTools } from '../extension/agent/tools.js';

// 1x1 transparent PNG, scaled header patched to 1920x1080 for dimension parsing
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
function pngWithSize(w: number, h: number): Buffer {
  const b = Buffer.from(PNG_1x1);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-req10-'));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, 'ui-bug.png'), pngWithSize(1920, 1080));
  await fs.writeFile(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
  return dir;
}

describe('REQ-10 image helpers', () => {
  it('parses PNG / GIF / JPEG / WebP dimensions from headers', () => {
    expect(imageDimensions(pngWithSize(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00]);
    expect(imageDimensions(gif)).toEqual({ width: 320, height: 240 });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03]);
    expect(imageDimensions(jpeg)).toEqual({ width: 800, height: 600 });
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0);
    webp.write('WEBP', 8);
    webp.write('VP8X', 12);
    webp.writeUIntLE(1023, 24, 3);
    webp.writeUIntLE(767, 27, 3);
    expect(imageDimensions(webp)).toEqual({ width: 1024, height: 768 });
  });

  it('infers vision support for common model families', () => {
    for (const id of ['claude-sonnet-4-5', 'gpt-4o', 'gpt-4.1-mini', 'gemini-2.5-pro', 'o4-mini', 'qwen-vl-max']) {
      expect(inferSupportsVision(id)).toBe(true);
    }
    for (const id of ['deepseek-chat', 'gpt-3.5-turbo', 'o3-mini', 'qwen2.5-coder-32b']) {
      expect(inferSupportsVision(id)).toBe(false);
    }
  });
});

describe('REQ-10 Read tool image support', () => {
  it('returns native ImageContent with resolution metadata for vision models', async () => {
    const dir = await workspace();
    const read = createCodingTools(dir, Type, { visionSupported: true }).find((t) => t.name === 'Read')!;
    const res = await read.execute('r1', { file_path: 'ui-bug.png' });
    expect(res.content[0]).toMatchObject({ type: 'text' });
    expect((res.content[0] as { text: string }).text).toContain('1920×1080');
    expect(res.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect((res.details as { image: { visionStatus: string; width: number } }).image).toMatchObject({ visionStatus: 'sent', width: 1920, height: 1080 });
  });

  it('does not send images to non-vision models and reports it explicitly', async () => {
    const dir = await workspace();
    const read = createCodingTools(dir, Type, { visionSupported: false }).find((t) => t.name === 'Read')!;
    const res = await read.execute('r2', { file_path: 'ui-bug.png' });
    expect(res.content).toHaveLength(1);
    expect((res.content[0] as { text: string }).text).toMatch(/NOT sent/);
    expect((res.details as { image: { visionStatus: string } }).image.visionStatus).toBe('unsupported');
  });

  it('reads SVG as text while exposing preview metadata', async () => {
    const dir = await workspace();
    const read = createCodingTools(dir, Type).find((t) => t.name === 'Read')!;
    const res = await read.execute('r3', { file_path: 'logo.svg' });
    expect((res.content[0] as { text: string }).text).toContain('<svg');
    expect((res.details as { image: { visionStatus: string } }).image.visionStatus).toBe('svg-text');
  });
});

function makeStream(model: Model<Api>, text: string) {
  const msg: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  const s = createAssistantMessageEventStream();
  s.push({ type: 'start', partial: msg });
  s.push({ type: 'done', reason: 'stop', message: msg });
  s.end(msg);
  return s;
}

function harness(modelId: string, contexts: Context[]) {
  const events: ExtensionEventMessage[] = [];
  const session: SessionDetail = { id: 's', title: 't', workspaceKey: 'k', createdAt: 0, updatedAt: 0, messageCount: 0, messages: [], agentMessages: [] };
  const profile: ModelProfile = { id: 'p', name: 'p', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', modelId };
  const runner = new AgentRunner(
    { resolveActiveProfile: async () => ({ profile, apiKey: 'k' }) } as never,
    new PolicyEngine({ approvalMode: 'silent-safe' }),
    { captureBeforeEdit: async () => {}, recordAfterEdit: async () => null } as never,
    {
      getActiveSession: () => session,
      listSessions: async () => [session],
      appendMessage: async (m: ChatMessage) => { session.messages.push(m); return session; },
      updateMessage: async (id: string, fn: (m: ChatMessage) => void) => { const t = session.messages.find((m) => m.id === id); if (t) fn(t); },
      saveAgentMessages: async () => {},
      saveActivePlan: async () => {},
    } as never,
    { getWorkspaceRoots: () => [os.tmpdir()], buildPromptWithContext: (text: string) => ({ prompt: text, labels: [] }), toRelativePath: (a: string) => a } as never,
    { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    (e) => events.push(e),
    {
      budgetOverride: () => ({ mode: 'unlimited', maxTurns: 0, maxTokenBudget: 0, loopBreakerThreshold: 4 }),
      thinkingPrefsOverride: () => ({ reasoningEffort: 'off', displayMode: 'auto-collapse' }),
      streamFnOverride: (model: Model<Api>, ctx: Context) => {
        contexts.push(ctx);
        return makeStream(model, 'I see a login form.') as never;
      },
    },
  );
  return { runner, events, session };
}

async function waitDone(events: ExtensionEventMessage[]): Promise<void> {
  const start = Date.now();
  while (!events.some((e) => e.kind === 'event:assistantDone') && Date.now() - start < 10_000) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('REQ-10 pasted images reach the model as ImageContent', () => {
  const image = { id: 'img1', name: 'shot.png', mimeType: 'image/png', data: PNG_1x1.toString('base64'), width: 1, height: 1 };

  it('sends attached images natively to vision models', async () => {
    const contexts: Context[] = [];
    const { runner, events, session } = harness('claude-sonnet-4-5', contexts);
    await runner.submitMessage('What is wrong in this screenshot?', undefined, [image]);
    await waitDone(events);
    const user = contexts[0].messages.find((m) => m.role === 'user')!;
    expect(Array.isArray(user.content)).toBe(true);
    const blocks = user.content as Array<{ type: string; mimeType?: string }>;
    expect(blocks.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true);
    const userMsg = session.messages.find((m) => m.role === 'user');
    expect(userMsg?.attachedImages).toHaveLength(1);
    expect(userMsg?.imageNotice).toBeUndefined();
  });

  it('drops images with an explicit notice for non-vision models', async () => {
    const contexts: Context[] = [];
    const { runner, events, session } = harness('deepseek-chat', contexts);
    await runner.submitMessage('Look at this', undefined, [image]);
    await waitDone(events);
    const user = contexts[0].messages.find((m) => m.role === 'user')!;
    const blocks = (Array.isArray(user.content) ? user.content : [{ type: 'text', text: user.content }]) as Array<{ type: string; text?: string }>;
    expect(blocks.some((b) => b.type === 'image')).toBe(false);
    expect(blocks.map((b) => b.text ?? '').join(' ')).toContain('does not support image input');
    expect(session.messages.find((m) => m.role === 'user')?.imageNotice).toBe('unsupported:deepseek-chat');
  });
});
