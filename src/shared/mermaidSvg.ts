/**
 * Zero-dependency, 100% CSP-safe (no eval / no inline scripts) Mermaid SVG renderer (REQ-12).
 * Supports Flowcharts/Graphs (TD/TB/LR/RL/BT), Sequence Diagrams, State Diagrams, and Pie Charts.
 */

export interface MermaidRenderResult {
  ok: boolean;
  svg?: string;
  diagramType?: 'flowchart' | 'sequence' | 'state' | 'pie';
  error?: string;
}

function escXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PIE_PALETTE = [
  '#4f8ff7',
  '#34d399',
  '#f59e0b',
  '#a78bfa',
  '#f472b6',
  '#38bdf8',
  '#fb7185',
  '#4ade80',
];

function stripComments(source: string): string[] {
  return source
    .split(/\r?\n/)
    .map((line) => line.replace(/%%.*$/, '').trim())
    .filter((line) => line.length > 0);
}

// ---------------------------------------------------------------------------
// 1. Pie Diagram
// ---------------------------------------------------------------------------

function renderPieDiagram(lines: string[]): MermaidRenderResult {
  let title = '';
  const slices: Array<{ label: string; value: number }> = [];

  for (const line of lines) {
    if (/^pie\b/i.test(line)) {
      const m = /\btitle\s+(.+)$/i.exec(line);
      if (m) title = m[1].trim();
      continue;
    }
    const titleLine = /^title\s+(.+)$/i.exec(line);
    if (titleLine) {
      title = titleLine[1].trim();
      continue;
    }
    const sliceMatch = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
    if (sliceMatch) {
      const val = Number(sliceMatch[2]);
      if (Number.isFinite(val) && val > 0) {
        slices.push({ label: sliceMatch[1].trim(), value: val });
      }
    }
  }

  if (slices.length === 0) {
    return { ok: false, error: 'Pie chart contains no valid `"Label" : number` slices.' };
  }

  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const cx = 135;
  const cy = title ? 145 : 125;
  const r = 85;
  const width = 460;
  const height = Math.max(cy + r + 28, (title ? 52 : 28) + slices.length * 24 + 20);

  let angle = -Math.PI / 2;
  const paths: string[] = [];
  const legend: string[] = [];

  slices.forEach((s, idx) => {
    const frac = s.value / total;
    const sweep = frac * Math.PI * 2;
    const endAngle = angle + sweep;
    const color = PIE_PALETTE[idx % PIE_PALETTE.length];

    if (slices.length === 1) {
      paths.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" />`);
    } else {
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(endAngle);
      const y2 = cy + r * Math.sin(endAngle);
      const largeArc = sweep > Math.PI ? 1 : 0;
      paths.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${color}" stroke="var(--vc-bg, #1e1e1e)" stroke-width="1.5" />`,
      );
    }

    const ly = (title ? 58 : 34) + idx * 22;
    const pct = (frac * 100).toFixed(1);
    legend.push(
      `<rect x="255" y="${ly - 9}" width="10" height="10" rx="2" fill="${color}" />` +
        `<text x="272" y="${ly}" font-size="11.5" fill="currentColor">${escXml(s.label)} (${pct}%)</text>`,
    );
    angle = endAngle;
  });

  const titleEl = title
    ? `<text x="${width / 2}" y="24" text-anchor="middle" font-size="13.5" font-weight="600" fill="currentColor">${escXml(title)}</text>`
    : '';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px;height:auto;font-family:system-ui,-apple-system,sans-serif">`,
    titleEl,
    ...paths,
    ...legend,
    '</svg>',
  ].join('');

  return { ok: true, svg, diagramType: 'pie' };
}

// ---------------------------------------------------------------------------
// 2. Sequence Diagram
// ---------------------------------------------------------------------------

function renderSequenceDiagram(lines: string[]): MermaidRenderResult {
  const participants: string[] = [];
  const aliases = new Map<string, string>();
  const ensureParticipant = (id: string, label?: string) => {
    const clean = id.trim();
    if (!clean) return;
    if (!participants.includes(clean)) participants.push(clean);
    if (label) aliases.set(clean, label.trim());
  };

  interface SeqStep {
    kind: 'msg' | 'note';
    from: string;
    to: string;
    text: string;
    dashed?: boolean;
  }
  const steps: SeqStep[] = [];

  for (const line of lines.slice(1)) {
    const pMatch = /^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pMatch) {
      ensureParticipant(pMatch[1], pMatch[2]);
      continue;
    }
    const noteMatch = /^Note\s+(?:over|right of|left of)\s+([^:]+):\s*(.+)$/i.exec(line);
    if (noteMatch) {
      const targets = noteMatch[1].split(',').map((s) => s.trim());
      for (const t of targets) ensureParticipant(t);
      steps.push({
        kind: 'note',
        from: targets[0],
        to: targets[targets.length - 1],
        text: noteMatch[2].trim(),
      });
      continue;
    }
    const msgMatch = /^([^\s-]+?)\s*(-->>|->>|-->|->)\s*([^\s:]+)\s*:\s*(.*)$/.exec(line);
    if (msgMatch) {
      const from = msgMatch[1].trim();
      const arrow = msgMatch[2];
      const to = msgMatch[3].trim();
      const text = msgMatch[4].trim();
      ensureParticipant(from);
      ensureParticipant(to);
      steps.push({ kind: 'msg', from, to, text, dashed: arrow.startsWith('--') });
    }
  }

  if (participants.length === 0 || steps.length === 0) {
    return { ok: false, error: 'Sequence diagram has no participants or messages.' };
  }

  const colGap = 155;
  const boxW = 116;
  const boxH = 30;
  const padX = 24;
  const topY = 16;
  const stepH = 44;
  const width = padX * 2 + Math.max(1, participants.length - 1) * colGap + boxW;
  const bottomY = topY + boxH + 24 + steps.length * stepH + 16;
  const height = bottomY + boxH + 16;

  const xOf = (id: string) => padX + boxW / 2 + participants.indexOf(id) * colGap;
  const els: string[] = [];

  // Arrowhead marker
  els.push(
    `<defs><marker id="vc-seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" /></marker></defs>`,
  );

  // Lifelines + Top/Bottom participant boxes
  for (const p of participants) {
    const cx = xOf(p);
    const label = aliases.get(p) ?? p;
    els.push(
      `<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${bottomY}" stroke="currentColor" stroke-opacity="0.28" stroke-dasharray="4 3" />`,
    );
    for (const y of [topY, bottomY]) {
      els.push(
        `<rect x="${cx - boxW / 2}" y="${y}" width="${boxW}" height="${boxH}" rx="6" fill="var(--vc-bg-elevated, #262626)" stroke="var(--vc-brand, #4f8ff7)" stroke-width="1.3" />` +
          `<text x="${cx}" y="${y + 19}" text-anchor="middle" font-size="11.5" font-weight="600" fill="currentColor">${escXml(label.slice(0, 18))}</text>`,
      );
    }
  }

  // Messages & notes
  steps.forEach((step, idx) => {
    const y = topY + boxH + 34 + idx * stepH;
    const x1 = xOf(step.from);
    const x2 = xOf(step.to);

    if (step.kind === 'note') {
      const left = Math.min(x1, x2) - 56;
      const right = Math.max(x1, x2) + 56;
      const nw = Math.max(112, right - left);
      els.push(
        `<rect x="${left}" y="${y - 14}" width="${nw}" height="24" rx="4" fill="var(--vc-brand-soft, rgba(79,143,247,0.16))" stroke="var(--vc-brand-border, rgba(79,143,247,0.5))" />` +
          `<text x="${left + nw / 2}" y="${y + 2}" text-anchor="middle" font-size="10.5" fill="currentColor">${escXml(step.text.slice(0, 42))}</text>`,
      );
      return;
    }

    const dash = step.dashed ? ' stroke-dasharray="5 3"' : '';
    if (x1 === x2) {
      els.push(
        `<path d="M ${x1} ${y - 6} H ${x1 + 36} V ${y + 10} H ${x1 + 2}" fill="none" stroke="currentColor" stroke-opacity="0.85" stroke-width="1.4"${dash} marker-end="url(#vc-seq-arrow)" />` +
          `<text x="${x1 + 42}" y="${y + 4}" font-size="10.5" fill="currentColor">${escXml(step.text.slice(0, 36))}</text>`,
      );
    } else {
      const dir = x2 > x1 ? 1 : -1;
      els.push(
        `<line x1="${x1}" y1="${y}" x2="${x2 - dir * 3}" y2="${y}" stroke="currentColor" stroke-opacity="0.85" stroke-width="1.4"${dash} marker-end="url(#vc-seq-arrow)" />` +
          `<text x="${(x1 + x2) / 2}" y="${y - 6}" text-anchor="middle" font-size="10.5" fill="currentColor">${escXml(step.text.slice(0, 38))}</text>`,
      );
    }
  });

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px;height:auto;font-family:system-ui,-apple-system,sans-serif">${els.join('')}</svg>`;
  return { ok: true, svg, diagramType: 'sequence' };
}

// ---------------------------------------------------------------------------
// 3. Flowchart / Graph & State Diagrams
// ---------------------------------------------------------------------------

type NodeShape = 'rect' | 'round' | 'diamond' | 'circle' | 'cylinder';

interface FlowNode {
  id: string;
  label: string;
  shape: NodeShape;
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

function parseNodeToken(rawToken: string): FlowNode | null {
  const token = rawToken.trim();
  if (!token) return null;
  if (token === '[*]') {
    return { id: '__start_end__', label: '●', shape: 'circle' };
  }

  // Match shapes: id((label)), id[(label)], id([label]), id{label}, id(label), id[label]
  const patterns: Array<{ re: RegExp; shape: NodeShape }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\((.+?)\)\)$/, shape: 'circle' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\((.+?)\)\]$/, shape: 'cylinder' },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\[(.+?)\]\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\{\{?(.+?)\}?\}/, shape: 'diamond' },
    { re: /^([A-Za-z0-9_.-]+)\s*\((.+?)\)$/, shape: 'round' },
    { re: /^([A-Za-z0-9_.-]+)\s*\[(.+?)\]$/, shape: 'rect' },
    { re: /^([A-Za-z0-9_.-]+)$/, shape: 'rect' },
  ];

  for (const p of patterns) {
    const m = p.re.exec(token);
    if (m) {
      const id = m[1];
      const rawLabel = (m[2] ?? m[1]).trim().replace(/^["']|["']$/g, '');
      return { id, label: rawLabel || id, shape: p.shape };
    }
  }
  return null;
}

function renderFlowOrStateDiagram(
  lines: string[],
  isState: boolean,
): MermaidRenderResult {
  const header = lines[0];
  let horizontal = false;
  if (!isState) {
    const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
    const dir = (dirMatch?.[1] ?? 'TD').toUpperCase();
    horizontal = dir === 'LR' || dir === 'RL';
  }

  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];

  const upsertNode = (n: FlowNode) => {
    const existing = nodes.get(n.id);
    if (!existing) {
      nodes.set(n.id, n);
    } else if (existing.label === existing.id && n.label !== n.id) {
      nodes.set(n.id, n);
    }
  };

  const edgeRe = /^(.+?)\s*(==>|-\.->|-->|---)\s*(?:\|([^|]+)\|)?\s*(.+)$/;
  const labeledArrowRe = /^(.+?)\s*--\s*([^->]+?)\s*-->\s*(.+)$/;
  const stateEdgeRe = /^(.+?)\s*-->\s*([^:]+?)(?:\s*:\s*(.+))?$/;

  for (const rawLine of lines.slice(1)) {
    const line = rawLine.replace(/;$/, '').trim();
    if (!line || /^(subgraph\b|end\b|classDef\b|class\b|style\b|linkStyle\b|direction\b)/i.test(line)) {
      continue;
    }

    if (isState) {
      const sm = stateEdgeRe.exec(line);
      if (sm) {
        const fromTok = sm[1].trim() === '[*]' ? { id: '__start__', label: 'Start', shape: 'circle' as const } : parseNodeToken(sm[1]);
        const toTok = sm[2].trim() === '[*]' ? { id: '__end__', label: 'End', shape: 'circle' as const } : parseNodeToken(sm[2]);
        if (fromTok && toTok) {
          upsertNode(fromTok);
          upsertNode(toTok);
          edges.push({ from: fromTok.id, to: toTok.id, label: sm[3]?.trim() });
          continue;
        }
      }
      const stateDesc = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
      if (stateDesc) {
        upsertNode({ id: stateDesc[2], label: stateDesc[1], shape: 'round' });
        continue;
      }
    }

    let m = labeledArrowRe.exec(line);
    if (m) {
      const a = parseNodeToken(m[1]);
      const b = parseNodeToken(m[3]);
      if (a && b) {
        upsertNode(a);
        upsertNode(b);
        edges.push({ from: a.id, to: b.id, label: m[2].trim() });
        continue;
      }
    }

    m = edgeRe.exec(line);
    if (m) {
      const a = parseNodeToken(m[1]);
      const b = parseNodeToken(m[4]);
      if (a && b) {
        upsertNode(a);
        upsertNode(b);
        edges.push({
          from: a.id,
          to: b.id,
          label: m[3]?.trim(),
          dashed: m[2].includes('.'),
        });
        continue;
      }
    }

    // Standalone node declaration
    const single = parseNodeToken(line);
    if (single) upsertNode(single);
  }

  if (nodes.size === 0) {
    return { ok: false, error: 'Diagram contains no recognized nodes or edges.' };
  }

  // Assign topological ranks (BFS from sources)
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of nodes.keys()) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const e of edges) {
    outgoing.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      rank.set(id, 0);
      queue.push(id);
    }
  }
  if (queue.length === 0) {
    const firstId = nodes.keys().next().value as string;
    rank.set(firstId, 0);
    queue.push(firstId);
  }

  let safety = 0;
  while (queue.length > 0 && safety < nodes.size * 6) {
    safety++;
    const cur = queue.shift()!;
    const r = rank.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      const prev = rank.get(next);
      if (prev === undefined || (prev < r + 1 && r + 1 <= nodes.size)) {
        rank.set(next, r + 1);
        queue.push(next);
      }
    }
  }
  for (const id of nodes.keys()) {
    if (!rank.has(id)) rank.set(id, 0);
  }

  const layers = new Map<number, FlowNode[]>();
  for (const node of nodes.values()) {
    const r = rank.get(node.id) ?? 0;
    const list = layers.get(r) ?? [];
    list.push(node);
    layers.set(r, list);
  }
  const sortedRanks = Array.from(layers.keys()).sort((a, b) => a - b);

  // Measure and place nodes
  const nodeW = 136;
  const nodeH = 40;
  const gapMain = horizontal ? 62 : 52;
  const gapCross = horizontal ? 30 : 34;
  const pad = 24;

  const maxLayerSize = Math.max(...sortedRanks.map((r) => layers.get(r)!.length));
  const pos = new Map<string, { x: number; y: number; w: number; h: number }>();

  sortedRanks.forEach((r, layerIdx) => {
    const layerNodes = layers.get(r)!;
    const crossSpan = layerNodes.length * (horizontal ? nodeH : nodeW) + (layerNodes.length - 1) * gapCross;
    const maxCrossSpan = maxLayerSize * (horizontal ? nodeH : nodeW) + (maxLayerSize - 1) * gapCross;
    const offset = (maxCrossSpan - crossSpan) / 2;

    layerNodes.forEach((n, idx) => {
      if (horizontal) {
        const x = pad + layerIdx * (nodeW + gapMain);
        const y = pad + offset + idx * (nodeH + gapCross);
        pos.set(n.id, { x, y, w: nodeW, h: nodeH });
      } else {
        const x = pad + offset + idx * (nodeW + gapCross);
        const y = pad + layerIdx * (nodeH + gapMain);
        pos.set(n.id, { x, y, w: nodeW, h: nodeH });
      }
    });
  });

  const width = horizontal
    ? pad * 2 + sortedRanks.length * nodeW + Math.max(0, sortedRanks.length - 1) * gapMain
    : pad * 2 + maxLayerSize * nodeW + Math.max(0, maxLayerSize - 1) * gapCross;
  const height = horizontal
    ? pad * 2 + maxLayerSize * nodeH + Math.max(0, maxLayerSize - 1) * gapCross
    : pad * 2 + sortedRanks.length * nodeH + Math.max(0, sortedRanks.length - 1) * gapMain;

  const els: string[] = [
    `<defs><marker id="vc-flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" fill-opacity="0.78" /></marker></defs>`,
  ];

  // Draw edges
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    let x1: number;
    let y1: number;
    let x2: number;
    let y2: number;
    let d: string;

    if (horizontal) {
      x1 = a.x + a.w;
      y1 = a.y + a.h / 2;
      x2 = b.x;
      y2 = b.y + b.h / 2;
      const mx = (x1 + x2) / 2;
      d = `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
    } else {
      x1 = a.x + a.w / 2;
      y1 = a.y + a.h;
      x2 = b.x + b.w / 2;
      y2 = b.y;
      const my = (y1 + y2) / 2;
      d = `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
    }

    const dash = e.dashed ? ' stroke-dasharray="5 3"' : '';
    els.push(
      `<path d="${d}" fill="none" stroke="currentColor" stroke-opacity="0.65" stroke-width="1.4"${dash} marker-end="url(#vc-flow-arrow)" />`,
    );
    if (e.label) {
      const lx = (x1 + x2) / 2;
      const ly = (y1 + y2) / 2 - 4;
      const pillW = Math.min(110, Math.max(32, e.label.length * 6.5 + 10));
      els.push(
        `<rect x="${lx - pillW / 2}" y="${ly - 10}" width="${pillW}" height="16" rx="4" fill="var(--vc-bg, #1e1e1e)" />` +
          `<text x="${lx}" y="${ly + 1}" text-anchor="middle" font-size="10" fill="currentColor" fill-opacity="0.85">${escXml(e.label.slice(0, 18))}</text>`,
      );
    }
  }

  // Draw nodes
  for (const n of nodes.values()) {
    const p = pos.get(n.id)!;
    const cx = p.x + p.w / 2;
    const cy = p.y + p.h / 2;
    const displayLabel = n.label.length > 20 ? `${n.label.slice(0, 19)}…` : n.label;

    if (n.shape === 'diamond') {
      const pts = `${cx},${p.y - 4} ${p.x + p.w + 4},${cy} ${cx},${p.y + p.h + 4} ${p.x - 4},${cy}`;
      els.push(
        `<polygon points="${pts}" fill="var(--vc-brand-soft, rgba(79,143,247,0.14))" stroke="var(--vc-brand, #4f8ff7)" stroke-width="1.4" />`,
      );
    } else if (n.shape === 'circle') {
      const rad = Math.min(p.w, p.h) / 2;
      els.push(
        `<circle cx="${cx}" cy="${cy}" r="${rad}" fill="var(--vc-brand-soft, rgba(79,143,247,0.16))" stroke="var(--vc-brand, #4f8ff7)" stroke-width="1.5" />`,
      );
    } else if (n.shape === 'cylinder') {
      els.push(
        `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" fill="var(--vc-bg-elevated, #262626)" stroke="var(--vc-brand, #4f8ff7)" stroke-width="1.4" />` +
          `<ellipse cx="${cx}" cy="${p.y + 6}" rx="${p.w / 2 - 4}" ry="4" fill="none" stroke="var(--vc-brand, #4f8ff7)" stroke-opacity="0.55" />`,
      );
    } else {
      const rx = n.shape === 'round' ? 18 : 6;
      els.push(
        `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="${rx}" fill="var(--vc-bg-elevated, #262626)" stroke="var(--vc-brand, #4f8ff7)" stroke-width="1.4" />`,
      );
    }

    els.push(
      `<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="11.5" font-weight="500" fill="currentColor">${escXml(displayLabel)}</text>`,
    );
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px;height:auto;font-family:system-ui,-apple-system,sans-serif">${els.join('')}</svg>`;
  return { ok: true, svg, diagramType: isState ? 'state' : 'flowchart' };
}

export function renderMermaidToSvg(source: string): MermaidRenderResult {
  const lines = stripComments(source);
  if (lines.length === 0) {
    return { ok: false, error: 'Empty Mermaid diagram.' };
  }
  const first = lines[0];
  if (/^pie\b/i.test(first)) {
    return renderPieDiagram(lines);
  }
  if (/^sequenceDiagram\b/i.test(first)) {
    return renderSequenceDiagram(lines);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
    return renderFlowOrStateDiagram(lines, true);
  }
  if (/^(?:flowchart|graph)\b/i.test(first)) {
    return renderFlowOrStateDiagram(lines, false);
  }
  return {
    ok: false,
    error: `Unsupported or malformed Mermaid header: "${first.slice(0, 48)}"`,
  };
}
