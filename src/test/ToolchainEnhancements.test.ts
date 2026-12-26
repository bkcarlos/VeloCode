import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { Type } from '@mariozechner/pi-ai';
import { afterEach, describe, expect, it } from 'vitest';
import { PolicyEngine } from '../extension/agent/PolicyEngine.js';
import { createCodingTools } from '../extension/agent/tools.js';
import { extractPdfText, parsePageRange } from '../extension/utils/pdfReader.js';
import { fetchWebPage, htmlToCleanText, searchWeb, validatePublicHttpUrl } from '../extension/utils/webTools.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

/**
 * Builds a minimal valid multi-page PDF buffer (mixing plain and FlateDecode streams + outlines).
 */
function buildSyntheticPdf(pageTexts: string[], outlineTitles: string[] = []): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const pageObjIds: number[] = [];
  let nextId = 3; // 1 = Catalog, 2 = Pages

  const pageBlocks: Array<{ pageId: number; contentId: number; text: string; compressed: boolean }> = [];
  for (let i = 0; i < pageTexts.length; i++) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageObjIds.push(pageId);
    pageBlocks.push({ pageId, contentId, text: pageTexts[i], compressed: i % 2 === 1 });
  }

  chunks.push(Buffer.from(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`, 'latin1'));
  chunks.push(
    Buffer.from(
      `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`,
      'latin1',
    ),
  );

  for (const pb of pageBlocks) {
    chunks.push(
      Buffer.from(
        `${pb.pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${pb.contentId} 0 R >>\nendobj\n`,
        'latin1',
      ),
    );
    const rawStream = Buffer.from(`BT\n/F1 12 Tf\n72 720 Td\n(${pb.text}) Tj\nET\n`, 'latin1');
    const body = pb.compressed ? zlib.deflateSync(rawStream) : rawStream;
    const filter = pb.compressed ? ' /Filter /FlateDecode' : '';
    chunks.push(
      Buffer.from(`${pb.contentId} 0 obj\n<< /Length ${body.length}${filter} >>\nstream\n`, 'latin1'),
      body,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }

  for (const title of outlineTitles) {
    const oid = nextId++;
    chunks.push(
      Buffer.from(`${oid} 0 obj\n<< /Title (${title}) /Parent 1 0 R >>\nendobj\n`, 'latin1'),
    );
  }

  chunks.push(Buffer.from('%%EOF\n', 'latin1'));
  return Buffer.concat(chunks);
}

describe('REQ-17 Built-in Coding Toolchain Enhancements', () => {
  it('extracts specified pages (1-5) and outline from local PDF files via Read tool', async () => {
    const dir = await makeTempDir('vc-pdf-');
    const pdfPath = path.join(dir, 'spec.pdf');
    const pdfBuf = buildSyntheticPdf(
      [
        'Chapter 1 Introduction',
        'Chapter 2 Architecture (FlateDecode)',
        'Chapter 3 Security Model',
        'Chapter 4 Diff Engine',
        'Chapter 5 Memory Layer',
        'Chapter 6 Appendix Excluded',
      ],
      ['Introduction', 'Architecture'],
    );
    await fs.writeFile(pdfPath, pdfBuf);

    expect(parsePageRange('1-5', 6)).toEqual([1, 2, 3, 4, 5]);
    const parsed = extractPdfText(pdfBuf, '1-5');
    expect(parsed.totalPages).toBe(6);
    expect(parsed.pages).toHaveLength(5);
    expect(parsed.outline).toEqual(['Introduction', 'Architecture']);

    const tools = createCodingTools(dir, Type);
    const readTool = tools.find((t) => t.name === 'Read')!;
    const res = await readTool.execute('tc_pdf', { file_path: 'spec.pdf', pages: '1-5' });
    const text = res.content.find((c) => c.type === 'text')!.text;

    expect(text).toContain('Chapter 1 Introduction');
    expect(text).toContain('Chapter 2 Architecture (FlateDecode)');
    expect(text).toContain('Chapter 5 Memory Layer');
    expect(text).not.toContain('Chapter 6 Appendix Excluded');
    expect(text).toContain('Outline:');
  });

  it('applies 5 edits atomically via MultiEdit and rolls back all files if any edit fails', async () => {
    const dir = await makeTempDir('vc-multiedit-');
    const fileA = path.join(dir, 'a.ts');
    const fileB = path.join(dir, 'b.ts');
    const origA = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n';
    const origB = 'export const ok = true;\n';
    await fs.writeFile(fileA, origA, 'utf8');
    await fs.writeFile(fileB, origB, 'utf8');

    const tools = createCodingTools(dir, Type);
    const multiEdit = tools.find((t) => t.name === 'MultiEdit')!;

    // 1. Atomic failure across multiple files leaves BOTH files untouched
    await expect(
      multiEdit.execute('tc_fail', {
        files: [
          { file_path: 'a.ts', edits: [{ old_string: 'const a = 1;', new_string: 'const a = 10;' }] },
          { file_path: 'b.ts', edits: [{ old_string: 'DOES_NOT_EXIST', new_string: 'nope' }] },
        ],
      }),
    ).rejects.toThrow(/Rolled back all edits/);

    expect(await fs.readFile(fileA, 'utf8')).toBe(origA);
    expect(await fs.readFile(fileB, 'utf8')).toBe(origB);

    // 2. Single-file 5-edit atomic success
    const okRes = await multiEdit.execute('tc_ok', {
      file_path: 'a.ts',
      edits: [
        { old_string: 'const a = 1;', new_string: 'const a = 10;' },
        { old_string: 'const b = 2;', new_string: 'const b = 20;' },
        { old_string: 'const c = 3;', new_string: 'const c = 30;' },
        { old_string: 'const d = 4;', new_string: 'const d = 40;' },
        { old_string: 'const e = 5;', new_string: 'const e = 50;' },
      ],
    });
    expect(okRes.content[0].type === 'text' && okRes.content[0].text).toContain('5 edit(s)');
    expect(await fs.readFile(fileA, 'utf8')).toBe(
      'const a = 10;\nconst b = 20;\nconst c = 30;\nconst d = 40;\nconst e = 50;\n',
    );
  });

  it('cleans HTML in WebFetch, parses clickable links in WebSearch, enforces SSRF & policy toggle', async () => {
    // SSRF guards
    expect(() => validatePublicHttpUrl('http://127.0.0.1:8080/admin')).toThrow(/private\/loopback/);
    expect(() => validatePublicHttpUrl('http://169.254.169.254/latest')).toThrow(/private\/loopback/);
    expect(() => validatePublicHttpUrl('file:///etc/passwd')).toThrow(/http/);

    const sampleHtml = `
      <!doctype html>
      <html>
        <head><title>Pi Agent &amp; Docs</title><script>alert(1)</script><style>body{color:red}</style></head>
        <body><h1>Getting Started</h1><p>Use <b>parallel</b> tool execution.</p></body>
      </html>`;
    const cleaned = htmlToCleanText(sampleHtml);
    expect(cleaned.title).toBe('Pi Agent & Docs');
    expect(cleaned.text).toContain('Getting Started');
    expect(cleaned.text).toContain('parallel');
    expect(cleaned.text).not.toContain('alert(1)');

    const ddgHtml = `
      <div class="result results_links">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fvitest.dev%2Fguide%2F">Vitest Guide</a>
        <a class="result__snippet">Next generation testing framework powered by Vite.</a>
      </div>`;

    const mockFetcher = async (url: string) => {
      if (url.includes('duckduckgo.com')) {
        return { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html' }, bodyText: ddgHtml };
      }
      return { status: 200, statusText: 'OK', headers: { 'content-type': 'text/html; charset=utf-8' }, bodyText: sampleHtml };
    };

    const hits = await searchWeb('vitest guide', { fetcher: mockFetcher });
    expect(hits).toHaveLength(1);
    expect(hits[0].url).toBe('https://vitest.dev/guide/');

    const fetched = await fetchWebPage('https://docs.example.com/pi', { fetcher: mockFetcher });
    expect(fetched.title).toBe('Pi Agent & Docs');

    // End-to-end tool invocation & PolicyEngine toggle
    const dir = await makeTempDir('vc-web-');
    const tools = createCodingTools(dir, Type, { enableWebTools: true, webFetcher: mockFetcher });
    const webSearchTool = tools.find((t) => t.name === 'WebSearch')!;
    const searchRes = await webSearchTool.execute('tc_ws', { query: 'vitest' });
    expect(searchRes.content[0].type === 'text' && searchRes.content[0].text).toContain(
      '[Vitest Guide](https://vitest.dev/guide/)',
    );

    const policyDisabled = new PolicyEngine({ enableWebTools: false });
    expect(policyDisabled.evaluate('WebSearch', { query: 'test' }, [dir]).decision).toBe('deny');
    expect(policyDisabled.evaluate('WebFetch', { url: 'https://example.com' }, [dir]).decision).toBe('deny');
  });

  it('executes concurrent read-only tool calls in parallel without blocking', async () => {
    const dir = await makeTempDir('vc-parallel-');
    const files = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'];
    await Promise.all(
      files.map((name, i) => fs.writeFile(path.join(dir, name), `content of file ${i + 1}\n`, 'utf8')),
    );

    const tools = createCodingTools(dir, Type);
    const readTool = tools.find((t) => t.name === 'Read')!;
    const results = await Promise.all(
      files.map((name, i) => readTool.execute(`tc_r_${i}`, { file_path: name })),
    );
    expect(results).toHaveLength(5);
    results.forEach((r, i) => {
      expect(r.content[0].type === 'text' && r.content[0].text).toContain(`content of file ${i + 1}`);
    });
  });
});
