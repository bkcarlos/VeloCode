import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Type } from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({}));

import { buildPiModel, compactAgentMessages } from '../extension/agent/AgentRunner.js';
import { createCodingTools } from '../extension/agent/tools.js';

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content.find((b) => b.type === 'text');
  return first?.text ?? '';
}

describe('createCodingTools (in-process Pi Agent toolset)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeWorkspace(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'velocode-tools-'));
    tempDirs.push(dir);
    return dir;
  }

  it('reports incremental Read ranges without sending duplicate file content', async () => {
    const cwd = await makeWorkspace();
    await fs.writeFile(path.join(cwd, 'long.txt'), 'line\n'.repeat(400));
    const read = createCodingTools(cwd, Type).find(t => t.name === 'Read')!;
    const updates: unknown[] = [];
    const result = await read.execute('r', { file_path: 'long.txt', offset: 8, limit: 300 }, undefined,
      update => { updates.push(update.details); });
    expect(updates).toMatchObject([{ startLine: 8, endLine: 135 }, { startLine: 8, endLine: 263 }]);
    expect(updates[0]).not.toHaveProperty('content');
    expect(result.details).toMatchObject({ endLine: 307, totalLines: 401 });
  });

  it('Write, Read, Edit, Glob, Grep, and Bash work end-to-end', async () => {
    const cwd = await makeWorkspace();
    const tools = createCodingTools(cwd, Type);
    const byName = new Map(tools.map((t) => [t.name, t]));

    // Write
    const writeRes = await byName.get('Write')!.execute('t1', {
      file_path: 'src/hello.ts',
      content: 'export function greet(name: string) {\n  return `Hello, ${name}!`;\n}\n',
    });
    expect(getFirstText(writeRes)).toContain('Wrote');

    // Read
    const readRes = await byName.get('Read')!.execute('t2', {
      file_path: 'src/hello.ts',
      offset: 1,
      limit: 10,
    });
    expect(getFirstText(readRes)).toContain('1 | export function greet');

    // Edit
    const editRes = await byName.get('Edit')!.execute('t3', {
      file_path: 'src/hello.ts',
      old_string: 'Hello, ${name}!',
      new_string: 'Hi, ${name}!',
    });
    expect(getFirstText(editRes)).toContain('Applied 1 edit(s)');
    const updated = await fs.readFile(path.join(cwd, 'src/hello.ts'), 'utf8');
    expect(updated).toContain('Hi, ${name}!');

    // Glob
    const globRes = await byName.get('Glob')!.execute('t4', { pattern: '**/*.ts' });
    expect(getFirstText(globRes)).toContain('src/hello.ts');

    // Grep
    const grepRes = await byName.get('Grep')!.execute('t5', { pattern: 'Hi, \\$\\{name\\}' });
    expect(getFirstText(grepRes)).toContain('src/hello.ts:2:');

    // Bash with streaming update
    const updates: string[] = [];
    const bashRes = await byName.get('Bash')!.execute(
      't6',
      { command: 'echo velocode-pi-ok' },
      undefined,
      (partial) => updates.push(getFirstText(partial)),
    );
    expect(getFirstText(bashRes)).toContain('velocode-pi-ok');
  });
});

describe('buildPiModel & compactAgentMessages', () => {
  it('maps protocols to native Pi APIs and applies third-party gateway compat overrides', () => {
    const thirdPartyOpenAi = buildPiModel({
      id: 'p1',
      name: 'Gateway',
      protocol: 'openai-chat',
      baseUrl: 'https://api.example.org',
      modelId: 'gemini-4-neon',
    });
    expect(thirdPartyOpenAi.api).toBe('openai-completions');
    expect(thirdPartyOpenAi.baseUrl).toBe('https://api.example.org/v1');
    expect(thirdPartyOpenAi.compat).toMatchObject({
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      supportsStore: false,
    });

    const gemini = buildPiModel({
      id: 'p2',
      name: 'Gemini',
      protocol: 'google-gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      modelId: 'gemini-2.5-pro',
    });
    expect(gemini.api).toBe('google-generative-ai');
    expect(gemini.provider).toBe('google');
    expect(gemini.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');

    const anthropic = buildPiModel({
      id: 'p3',
      name: 'Anthropic GW',
      protocol: 'anthropic',
      baseUrl: 'https://api.example.org/v1',
      modelId: 'claude-sonnet-5-5',
    });
    expect(anthropic.api).toBe('anthropic-messages');
    expect(anthropic.baseUrl).toBe('https://api.example.org');
  });

  it('compacts oversized older toolResult messages while preserving recent turns', () => {
    const bigText = 'x'.repeat(5000);
    const messages = Array.from({ length: 14 }, (_, idx) => ({
      role: 'toolResult' as const,
      toolCallId: `tc_${idx}`,
      toolName: 'Read',
      content: [{ type: 'text' as const, text: bigText }],
      isError: false,
      timestamp: idx,
    }));

    const compacted = compactAgentMessages(messages, 10_000, 4);
    expect(compacted).toHaveLength(14);
    // Earlier message was compacted
    const earlyText = (compacted[0] as { content: Array<{ text: string }> }).content[0].text;
    expect(earlyText).toContain('compacted earlier tool output');
    expect(earlyText.length).toBeLessThan(1200);
    // Recent message kept verbatim
    const recentText = (compacted[13] as { content: Array<{ text: string }> }).content[0].text;
    expect(recentText.length).toBe(5000);
  });
});
