import hljs from 'highlight.js/lib/common';

const EXT_LANG: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  vue: 'xml',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  sql: 'sql',
  swift: 'swift',
  lua: 'lua',
  pl: 'perl',
  r: 'r',
  dart: 'dart',
};

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function languageFromPath(filePath: string): string | undefined {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  if (/^dockerfile$/i.test(base)) return hljs.getLanguage('dockerfile') ? 'dockerfile' : undefined;
  if (/^makefile$/i.test(base)) return hljs.getLanguage('makefile') ? 'makefile' : undefined;
  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  const lang = EXT_LANG[ext];
  return lang && hljs.getLanguage(lang) ? lang : undefined;
}

const cache = new Map<string, string>();
const MAX_CACHE = 4000;

/** Highlights a single source line to safe HTML (falls back to escaped text). */
export function highlightLine(text: string, lang?: string): string {
  const clean = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (!lang || !clean) return escapeHtml(clean);
  const key = `${lang}\u0000${clean}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let html: string;
  try {
    html = hljs.highlight(clean, { language: lang, ignoreIllegals: true }).value;
  } catch {
    html = escapeHtml(clean);
  }
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, html);
  return html;
}
