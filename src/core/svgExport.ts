import type { ImpactEdge, ImpactNode } from './types.ts';

/** Escapes text for SVG/XML content and attribute values. */
export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** Standalone SVG of the storyboard (cards + Bezier edges) for the SVG/PNG export buttons. */
export function buildStoryboardSvg(nodes: ImpactNode[], edges: ImpactEdge[]): string {
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const pad = 80;
  const maxX = Math.max(1000, ...nodes.map((n) => n.x + 280)) + pad;
  const maxY = Math.max(680, ...nodes.map((n) => n.y + 140)) + pad;
  const edgePaths = edges
    .map((edge) => {
      const s = nodesById.get(edge.source);
      const t = nodesById.get(edge.target);
      if (!s || !t) return '';
      const x1 = s.x + 250;
      const y1 = s.y + 44;
      const x2 = t.x;
      const y2 = t.y + 44;
      const cx = (x1 + x2) / 2;
      const color = edge.kind === 'calls' ? '#38bdf8' : '#a78bfa';
      return `<path d="M ${x1} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${x2} ${y2}" fill="none" stroke="${color}" stroke-width="2" stroke-opacity="0.7" />`;
    })
    .join('\n');

  const nodeBoxes = nodes
    .map((n) => {
      const stroke = n.impact === 'high' ? '#f43f5e' : n.impact === 'medium' ? '#f59e0b' : '#10b981';
      return `<g transform="translate(${n.x},${n.y})">
          <rect width="250" height="96" rx="12" fill="#111827" stroke="${stroke}" stroke-width="2" />
          <text x="14" y="26" fill="#f8fafc" font-family="monospace" font-size="13" font-weight="700">${escapeXml(n.name)}</text>
          <text x="14" y="48" fill="#94a3b8" font-family="monospace" font-size="11">${escapeXml(n.filePath)}</text>
          <text x="14" y="72" fill="${stroke}" font-family="sans-serif" font-size="11">${n.impact.toUpperCase()} (${n.impactScore}) · +${n.additions} -${n.deletions}</text>
        </g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${maxX}" height="${maxY}" viewBox="0 0 ${maxX} ${maxY}">
      <rect width="100%" height="100%" fill="#0B0F17" />
      ${edgePaths}
      ${nodeBoxes}
    </svg>`;
}
