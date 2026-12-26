export type ChartKind = 'bar' | 'line' | 'area' | 'pie' | 'scatter';

export interface TabularDataset {
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
}

export interface ChartSpec {
  type: ChartKind;
  title?: string;
  xField: string;
  yFields: string[];
  data: Array<Record<string, string | number | null>>;
  columns: string[];
}

export type MarkdownVisualBlock =
  | { kind: 'markdown'; raw: string }
  | { kind: 'mermaid'; raw: string; incomplete: boolean }
  | { kind: 'chart'; lang: string; raw: string; incomplete: boolean }
  | { kind: 'table'; raw: string; dataset: TabularDataset | null }
  | { kind: 'data'; lang: 'json' | 'csv'; raw: string; dataset: TabularDataset | null; incomplete: boolean };

const MAX_ROWS = 500;
const MAX_COLUMNS = 30;

/**
 * Parses numeric-looking table cells (`1,234`, `42.5%`, `$99.10`, `-3.2`) into finite numbers.
 */
export function parseNumericCell(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/^[$€£¥+]/, '')
    .replace(/%$/, '')
    .replace(/,/g, '')
    .trim();
  if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(cleaned)) {
    return null;
  }
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function normalizeCellValue(val: unknown): string | number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'string') {
    const num = parseNumericCell(val);
    // Keep pure strings (like "2024-01") as strings, convert plain numbers/percentages/currencies
    if (num !== null && !/^\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?$/.test(val.trim())) {
      return num;
    }
    return val.trim();
  }
  return JSON.stringify(val);
}

/**
 * Parses a GitHub-flavored Markdown pipe table into a `TabularDataset`.
 */
export function parseMarkdownTable(raw: string): TabularDataset | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 3) return null;

  const splitRow = (line: string): string[] => {
    const stripped = line.replace(/^\|/, '').replace(/\|$/, '');
    return stripped.split('|').map((c) => c.trim());
  };

  const headers = splitRow(lines[0]).slice(0, MAX_COLUMNS);
  if (headers.length < 2 || headers.some((h) => !h)) return null;

  const sepCells = splitRow(lines[1]);
  if (sepCells.length < headers.length || !sepCells.every((c) => /^:?-{2,}:?$/.test(c))) {
    return null;
  }

  const rows: Array<Record<string, string | number | null>> = [];
  for (let i = 2; i < lines.length && rows.length < MAX_ROWS; i++) {
    if (!lines[i].includes('|')) break;
    const cells = splitRow(lines[i]);
    const row: Record<string, string | number | null> = {};
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]] = normalizeCellValue(cells[c] ?? '');
    }
    rows.push(row);
  }

  if (rows.length < 2) return null;
  return { columns: headers, rows };
}

/**
 * Parses CSV/TSV text (RFC-4180 quoted fields supported) into a `TabularDataset`.
 */
export function parseCsvData(raw: string): TabularDataset | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 3) return null;

  const delimiter = lines[0].includes('\t') && !lines[0].includes(',') ? '\t' : ',';

  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delimiter && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = parseLine(lines[0]).slice(0, MAX_COLUMNS);
  if (headers.length < 2 || headers.some((h) => !h)) return null;

  const rows: Array<Record<string, string | number | null>> = [];
  for (let i = 1; i < lines.length && rows.length < MAX_ROWS; i++) {
    const cells = parseLine(lines[i]);
    if (cells.length < 2) continue;
    const row: Record<string, string | number | null> = {};
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]] = normalizeCellValue(cells[c] ?? '');
    }
    rows.push(row);
  }
  if (rows.length < 2) return null;
  return { columns: headers, rows };
}

/**
 * Checks whether a dataset has at least 2 rows and at least 1 numeric column suitable for charting.
 */
export function isVisualizableDataset(dataset: TabularDataset | null): dataset is TabularDataset {
  if (!dataset || dataset.rows.length < 2 || dataset.columns.length < 2) return false;
  return getNumericColumns(dataset).length >= 1;
}

export function getNumericColumns(dataset: TabularDataset): string[] {
  const numeric: string[] = [];
  for (const col of dataset.columns) {
    let validCount = 0;
    let nonEmptyCount = 0;
    for (const row of dataset.rows) {
      const v = row[col];
      if (v === null || v === undefined || v === '') continue;
      nonEmptyCount++;
      if (typeof v === 'number' && Number.isFinite(v)) validCount++;
    }
    if (nonEmptyCount > 0 && validCount / nonEmptyCount >= 0.7) {
      numeric.push(col);
    }
  }
  return numeric;
}

function looksTemporal(values: Array<string | number | null>): boolean {
  const samples = values.filter((v) => v !== null && v !== '').map(String);
  if (samples.length < 2) return false;
  const dateRe =
    /^(?:\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?|Q[1-4]\s*\d{2,4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b|\d{1,2}月|\d{4}年|Day\s*\d+|Week\s*\d+|T\+\d+|\d{1,2}:\d{2})/i;
  const matched = samples.filter((s) => dateRe.test(s.trim())).length;
  return matched / samples.length >= 0.6;
}

/**
 * Infers a declarative `ChartSpec` from a tabular dataset (auto-picks bar / line / pie / scatter).
 */
export function inferChartSpec(dataset: TabularDataset, title?: string): ChartSpec | null {
  const numericCols = getNumericColumns(dataset);
  if (numericCols.length === 0 || dataset.rows.length < 2) return null;

  const nonNumericCols = dataset.columns.filter((c) => !numericCols.includes(c));
  const xField = nonNumericCols[0] ?? dataset.columns[0];
  const yFields = numericCols.filter((c) => c !== xField);
  if (yFields.length === 0) {
    // All columns are numeric -> use first as X, rest as Y
    yFields.push(numericCols[numericCols.length - 1]);
  }

  let type: ChartKind = 'bar';
  const xValues = dataset.rows.map((r) => r[xField]);

  if (nonNumericCols.length === 0 && numericCols.length >= 2) {
    type = 'scatter';
  } else if (looksTemporal(xValues)) {
    type = 'line';
  } else if (
    yFields.length === 1 &&
    dataset.rows.length <= 7 &&
    /share|ratio|percent|pct|占比|比例|份额|distribution/i.test(yFields[0]) &&
    dataset.rows.every((r) => typeof r[yFields[0]] === 'number' && (r[yFields[0]] as number) >= 0)
  ) {
    type = 'pie';
  }

  return {
    type,
    title,
    xField,
    yFields: yFields.slice(0, 6),
    data: dataset.rows,
    columns: dataset.columns,
  };
}

const VALID_CHART_TYPES = new Set<ChartKind>(['bar', 'line', 'area', 'pie', 'scatter']);

function normalizeChartType(raw: unknown): ChartKind | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (VALID_CHART_TYPES.has(lower as ChartKind)) return lower as ChartKind;
  if (lower === 'column') return 'bar';
  if (lower === 'donut' || lower === 'doughnut') return 'pie';
  return undefined;
}

/**
 * Parses a pure JSON declarative chart spec (supports VeloCode schema, array of objects,
 * Vega-Lite-like `{ data: { values }, mark, encoding }`, and ECharts-like `{ xAxis, series }`).
 * Strictly JSON.parse only — zero eval / zero arbitrary JS execution.
 */
export function parseDeclarativeChartJson(raw: string): { spec: ChartSpec | null; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      spec: null,
      error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Case 1: plain array of row objects
  if (Array.isArray(parsed)) {
    const ds = rowsArrayToDataset(parsed);
    if (!ds) return { spec: null, error: 'JSON array must contain at least 2 row objects with numeric values.' };
    const spec = inferChartSpec(ds);
    return spec ? { spec } : { spec: null, error: 'No numeric columns found to plot.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { spec: null, error: 'Chart config must be a JSON object or array.' };
  }

  const obj = parsed as Record<string, unknown>;
  const title =
    typeof obj.title === 'string'
      ? obj.title
      : obj.title && typeof obj.title === 'object' && typeof (obj.title as { text?: unknown }).text === 'string'
        ? String((obj.title as { text: string }).text)
        : undefined;

  // Case 2: ECharts-like `{ xAxis: { data: [...] }, series: [{ name, type, data: [...] }] }`
  if (Array.isArray(obj.series) && obj.series.length > 0) {
    const xAxisObj = Array.isArray(obj.xAxis) ? obj.xAxis[0] : obj.xAxis;
    const categories =
      xAxisObj && typeof xAxisObj === 'object' && Array.isArray((xAxisObj as { data?: unknown[] }).data)
        ? (xAxisObj as { data: unknown[] }).data
        : null;

    const firstSeries = obj.series[0] as Record<string, unknown>;
    const inferredType = normalizeChartType(firstSeries?.type ?? obj.type) ?? 'bar';

    // Pie series: series: [{ type: 'pie', data: [{ name, value }] }]
    if (inferredType === 'pie' && Array.isArray(firstSeries.data)) {
      const rows = (firstSeries.data as unknown[])
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object'))
        .slice(0, MAX_ROWS)
        .map((d) => ({
          name: String(d.name ?? ''),
          value: normalizeCellValue(d.value),
        }));
      if (rows.length >= 2) {
        return {
          spec: {
            type: 'pie',
            title,
            xField: 'name',
            yFields: ['value'],
            data: rows,
            columns: ['name', 'value'],
          },
        };
      }
    }

    if (categories && categories.length >= 2) {
      const seriesList = (obj.series as unknown[])
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && Array.isArray((s as { data?: unknown[] }).data)))
        .slice(0, 6);
      if (seriesList.length > 0) {
        const yFields = seriesList.map((s, idx) =>
          typeof s.name === 'string' && s.name.trim() ? s.name.trim() : `Series ${idx + 1}`,
        );
        const rows: Array<Record<string, string | number | null>> = [];
        for (let i = 0; i < Math.min(categories.length, MAX_ROWS); i++) {
          const row: Record<string, string | number | null> = {
            category: normalizeCellValue(categories[i]),
          };
          for (let s = 0; s < seriesList.length; s++) {
            const arr = seriesList[s].data as unknown[];
            const cell = arr[i];
            const val = cell && typeof cell === 'object' && 'value' in cell ? (cell as { value: unknown }).value : cell;
            row[yFields[s]] = normalizeCellValue(val);
          }
          rows.push(row);
        }
        return {
          spec: {
            type: inferredType,
            title,
            xField: 'category',
            yFields,
            data: rows,
            columns: ['category', ...yFields],
          },
        };
      }
    }
  }

  // Case 3: VeloCode / Vega-Lite declarative schema `{ type/mark, xField/x, yFields/y, data: [...] | { values: [...] } }`
  const rawData = Array.isArray(obj.data)
    ? obj.data
    : obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as { values?: unknown[] }).values)
      ? (obj.data as { values: unknown[] }).values
      : Array.isArray(obj.values)
        ? obj.values
        : null;

  if (!rawData) {
    return { spec: null, error: 'Chart JSON must include a `data` array or `series` array.' };
  }

  const ds = rowsArrayToDataset(rawData);
  if (!ds) {
    return { spec: null, error: 'Chart `data` must contain at least 2 row objects.' };
  }

  const base = inferChartSpec(ds, title);
  if (!base) {
    return { spec: null, error: 'No numeric columns found in chart `data`.' };
  }

  const mark =
    typeof obj.mark === 'string'
      ? obj.mark
      : obj.mark && typeof obj.mark === 'object'
        ? (obj.mark as { type?: unknown }).type
        : undefined;
  const explicitType = normalizeChartType(obj.type ?? obj.chartType ?? mark);
  const enc = obj.encoding && typeof obj.encoding === 'object' ? (obj.encoding as Record<string, { field?: unknown }>) : undefined;
  const explicitX =
    (typeof obj.xField === 'string' && obj.xField) ||
    (typeof obj.x === 'string' && obj.x) ||
    (typeof enc?.x?.field === 'string' && enc.x.field) ||
    undefined;
  const explicitY = Array.isArray(obj.yFields)
    ? obj.yFields.filter((y): y is string => typeof y === 'string' && ds.columns.includes(y))
    : typeof obj.yField === 'string' && ds.columns.includes(obj.yField)
      ? [obj.yField]
      : typeof obj.y === 'string' && ds.columns.includes(obj.y)
        ? [obj.y]
        : typeof enc?.y?.field === 'string' && ds.columns.includes(enc.y.field)
          ? [enc.y.field]
          : undefined;

  return {
    spec: {
      ...base,
      type: explicitType ?? base.type,
      xField: explicitX && ds.columns.includes(explicitX) ? explicitX : base.xField,
      yFields: explicitY && explicitY.length > 0 ? explicitY.slice(0, 6) : base.yFields,
    },
  };
}

export function rowsArrayToDataset(rawRows: unknown[]): TabularDataset | null {
  const objects = rawRows
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
    .slice(0, MAX_ROWS);
  if (objects.length < 2) return null;

  const colSet = new Set<string>();
  for (const obj of objects) {
    for (const k of Object.keys(obj)) {
      if (colSet.size < MAX_COLUMNS) colSet.add(k);
    }
  }
  const columns = Array.from(colSet);
  if (columns.length < 2) return null;

  const rows = objects.map((obj) => {
    const row: Record<string, string | number | null> = {};
    for (const c of columns) {
      row[c] = normalizeCellValue(obj[c]);
    }
    return row;
  });
  return { columns, rows };
}

/** Extract bounded tabular data before the plain-text tool preview is truncated. */
export function toolDataset(value: unknown): TabularDataset | undefined {
  try {
    if (typeof value === 'string') {
      if (value.length > 200_000) return;
      const text = value.trim();
      if (/^[{\[]/.test(text)) value = JSON.parse(text);
      else {
        const table = text.startsWith('|') ? parseMarkdownTable(text) : parseCsvData(text);
        return isVisualizableDataset(table) ? table : undefined;
      }
    }
    const result = value as Record<string, unknown> | null;
    let rows = Array.isArray(value) ? value : result?.rows ?? result?.data ?? result?.results;
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_ROWS) return;
    const columns = result?.columns;
    if (Array.isArray(columns) && Array.isArray(rows[0])) {
      if (columns.length > MAX_COLUMNS || !columns.every(c => typeof c === 'string')) return;
      rows = rows.map(row => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
    }
    if (!Array.isArray(rows)) return;
    const table = rowsArrayToDataset(rows);
    if (isVisualizableDataset(table) && JSON.stringify(table).length <= 100_000) return table;
  } catch {
    // Unrecognized external output stays plain text.
  }
}

const CHART_FENCE_LANGS = new Set(['chart', 'velochart', 'echarts', 'vega-lite', 'vegalite']);

/**
 * Splits a Markdown string into interleaved prose, Mermaid, declarative chart, Markdown table,
 * and JSON/CSV data blocks so `MarkdownView.vue` can enhance them inline with charts & diagrams.
 */
export function splitMarkdownBlocks(markdown: string): MarkdownVisualBlock[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const blocks: MarkdownVisualBlock[] = [];
  let proseBuf: string[] = [];

  const flushProse = () => {
    if (proseBuf.length === 0) return;
    const text = proseBuf.join('\n');
    proseBuf = [];
    if (text.trim()) {
      blocks.push({ kind: 'markdown', raw: text });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Check fenced code blocks (```lang)
    const fenceMatch = /^(\s*)(`{3,}|~{3,})\s*([a-zA-Z0-9_-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[2];
      const fenceChar = fenceMarker[0];
      const fenceLen = fenceMarker.length;
      const lang = (fenceMatch[3] || '').trim().toLowerCase();
      const bodyLines: string[] = [];
      let closed = false;
      let j = i + 1;
      while (j < lines.length) {
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(lines[j])) {
          closed = true;
          j++;
          break;
        }
        bodyLines.push(lines[j]);
        j++;
      }
      const rawBody = bodyLines.join('\n');

      if (lang === 'mermaid') {
        flushProse();
        blocks.push({ kind: 'mermaid', raw: rawBody, incomplete: !closed });
        i = j;
        continue;
      }

      if (CHART_FENCE_LANGS.has(lang)) {
        flushProse();
        blocks.push({ kind: 'chart', lang, raw: rawBody, incomplete: !closed });
        i = j;
        continue;
      }

      if (lang === 'json' || lang === 'csv' || lang === 'tsv') {
        const dataLang: 'json' | 'csv' = lang === 'json' ? 'json' : 'csv';
        let ds: TabularDataset | null = null;
        if (closed) {
          if (dataLang === 'csv') {
            ds = parseCsvData(rawBody);
          } else {
            const parsed = parseDeclarativeChartJson(rawBody);
            if (parsed.spec) {
              ds = { columns: parsed.spec.columns, rows: parsed.spec.data };
            }
          }
        }
        if (isVisualizableDataset(ds)) {
          flushProse();
          blocks.push({ kind: 'data', lang: dataLang, raw: rawBody, dataset: ds, incomplete: !closed });
          i = j;
          continue;
        }
      }

      // Regular code fence -> keep inside prose markdown
      for (let k = i; k < j; k++) proseBuf.push(lines[k]);
      i = j;
      continue;
    }

    // 2. Check GFM pipe table (header | sep | >= 2 data rows)
    if (
      line.includes('|') &&
      i + 2 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
        j++;
      }
      const tableRaw = lines.slice(i, j).join('\n');
      const ds = parseMarkdownTable(tableRaw);
      if (isVisualizableDataset(ds)) {
        flushProse();
        blocks.push({ kind: 'table', raw: tableRaw, dataset: ds });
        i = j;
        continue;
      }
    }

    proseBuf.push(line);
    i++;
  }

  flushProse();
  return blocks;
}
