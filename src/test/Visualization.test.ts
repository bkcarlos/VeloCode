import { describe, expect, it } from 'vitest';
import { renderMermaidToSvg } from '../shared/mermaidSvg.js';
import {
  inferChartSpec,
  parseCsvData,
  parseDeclarativeChartJson,
  parseMarkdownTable,
  splitMarkdownBlocks,
  toolDataset,
} from '../shared/visualization.js';

describe('REQ-12 In-Chat Auto Data Visualization & Mermaid', () => {
  it('visualizes structured MCP and SQL results without evaluating malformed output', () => {
    const rows = [{ city: '深圳', count: 2 }, { city: '成都', count: 3 }];
    expect(toolDataset({ rows })?.rows).toEqual(rows);
    expect(toolDataset(JSON.stringify({ results: rows }))?.rows).toEqual(rows);
    expect(toolDataset({ columns: ['city', 'count'], rows: [['深圳', 2], ['成都', 3]] })?.rows).toEqual(rows);
    expect(toolDataset('city,count\n深圳,2\n成都,3')?.rows).toEqual(rows);
    expect(toolDataset('[{broken')).toBeUndefined();
    expect(toolDataset({ rows: Array(501).fill(rows[0]) })).toBeUndefined();
  });

  it('parses Markdown tables & CSV data and infers optimal chart types (line/bar/pie/scatter)', () => {
    const mdTable = [
      '| Month | Revenue | Cost |',
      '| --- | ---: | ---: |',
      '| 2026-01 | $12,000 | $8,500 |',
      '| 2026-02 | $15,400 | $9,100 |',
      '| 2026-03 | $18,900 | $10,200 |',
    ].join('\n');
    const ds = parseMarkdownTable(mdTable);
    expect(ds).not.toBeNull();
    expect(ds!.rows).toHaveLength(3);
    expect(ds!.rows[0].Revenue).toBe(12000);

    // Temporal X axis -> inferred line chart
    const lineSpec = inferChartSpec(ds!);
    expect(lineSpec?.type).toBe('line');
    expect(lineSpec?.xField).toBe('Month');
    expect(lineSpec?.yFields).toEqual(['Revenue', 'Cost']);

    // Share/percentage single series -> inferred pie chart
    const csvPie = 'Browser,Share\nChrome,65%\nSafari,20%\nFirefox,15%';
    const pieDs = parseCsvData(csvPie);
    expect(pieDs).not.toBeNull();
    expect(inferChartSpec(pieDs!)?.type).toBe('pie');

    // Pure numeric columns -> inferred scatter plot
    const csvScatter = 'Latency,Throughput\n10,500\n20,420\n35,310';
    const scatterDs = parseCsvData(csvScatter);
    expect(inferChartSpec(scatterDs!)?.type).toBe('scatter');
  });

  it('validates declarative chart JSON (VeloCode, ECharts, Vega-Lite) and falls back cleanly on malformed JSON', () => {
    // ECharts-like declarative schema
    const echarts = parseDeclarativeChartJson(
      JSON.stringify({
        title: { text: 'API Latency' },
        xAxis: { data: ['Auth', 'Search', 'Checkout'] },
        series: [{ name: 'P95 (ms)', type: 'bar', data: [42, 118, 86] }],
      }),
    );
    expect(echarts.spec).not.toBeNull();
    expect(echarts.spec!.title).toBe('API Latency');
    expect(echarts.spec!.type).toBe('bar');
    expect(echarts.spec!.data).toHaveLength(3);

    // Vega-Lite-like declarative schema
    const vega = parseDeclarativeChartJson(
      JSON.stringify({
        mark: 'area',
        data: { values: [{ day: 'Day 1', cpu: 30 }, { day: 'Day 2', cpu: 55 }] },
        encoding: { x: { field: 'day' }, y: { field: 'cpu' } },
      }),
    );
    expect(vega.spec?.type).toBe('area');
    expect(vega.spec?.xField).toBe('day');
    expect(vega.spec?.yFields).toEqual(['cpu']);

    // Malformed JSON never throws and returns structured error for graceful fallback
    const bad = parseDeclarativeChartJson('{ broken json');
    expect(bad.spec).toBeNull();
    expect(bad.error).toContain('Invalid JSON');
  });

  it('splits Markdown into interleaved prose, Mermaid, chart, table, and streaming incomplete blocks', () => {
    const md = [
      'Here is the architecture:',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[Webview] --> B[Extension]',
      '```',
      '',
      '| Service | Errors |',
      '| --- | --- |',
      '| API | 3 |',
      '| Worker | 12 |',
      '',
      '```chart',
      '{ "type": "bar", "data": [',
    ].join('\n');

    const blocks = splitMarkdownBlocks(md);
    expect(blocks.map((b) => b.kind)).toEqual(['markdown', 'mermaid', 'table', 'chart']);
    expect(blocks[1].kind === 'mermaid' && blocks[1].incomplete).toBe(false);
    expect(blocks[3].kind === 'chart' && blocks[3].incomplete).toBe(true);
  });

  it('renders Mermaid flowcharts, sequence diagrams, state diagrams, and pie charts to safe SVG with error fallback', () => {
    const flow = renderMermaidToSvg('flowchart LR\n  A[Client] -->|HTTP| B{Gateway}\n  B --> C[(Database)]');
    expect(flow.ok).toBe(true);
    expect(flow.diagramType).toBe('flowchart');
    expect(flow.svg).toContain('<svg');
    expect(flow.svg).toContain('Client');
    expect(flow.svg).toContain('Database');
    expect(flow.svg).not.toContain('<script');

    const seq = renderMermaidToSvg('sequenceDiagram\n  User->>API: POST /login\n  API-->>User: 200 OK');
    expect(seq.ok).toBe(true);
    expect(seq.diagramType).toBe('sequence');
    expect(seq.svg).toContain('POST /login');

    const state = renderMermaidToSvg('stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running : start');
    expect(state.ok).toBe(true);
    expect(state.diagramType).toBe('state');

    const pie = renderMermaidToSvg('pie title Traffic\n  "Mobile" : 70\n  "Desktop" : 30');
    expect(pie.ok).toBe(true);
    expect(pie.diagramType).toBe('pie');
    expect(pie.svg).toContain('Mobile (70.0%)');

    const invalid = renderMermaidToSvg('totally invalid mermaid diagram');
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toBeTruthy();
  });
});
