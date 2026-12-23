import type { ImpactEdge, ImpactNode } from './types.ts';

/** Escapes text for SVG/XML content and attribute values. */
export function escapeXml(text: string): string {
  return text.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** Standalone SVG of the storyboard (cards + Bezier edges) for the SVG/PNG export buttons. */
export function buildStoryboardSvg(nodes: ImpactNode[], edges: ImpactEdge[]): string {
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const pad = 80;
  // The radial layout and dragged cards can have negative positions.
  let [minX, minY, maxX, maxY] = [0, 0, 1000, 680];
  for (const n of nodes) {
    minX = Math.min(minX, n.x - pad);
    minY = Math.min(minY, n.y - pad);
    maxX = Math.max(maxX, n.x + 280);
    maxY = Math.max(maxY, n.y + 140);
  }
  const width = Math.ceil(maxX + pad - minX);
  const height = Math.ceil(maxY + pad - minY);
  const cut = (t: string, max: number) => (Array.from(t).length > max ? `${Array.from(t).slice(0, max - 1).join('')}…` : t);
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
          <text x="14" y="26" fill="#f8fafc" font-family="monospace" font-size="13" font-weight="700">${escapeXml(cut(n.name, 30))}</text>
          <text x="14" y="48" fill="#94a3b8" font-family="monospace" font-size="11">${escapeXml(cut(n.filePath, 35))}</text>
          <text x="14" y="72" fill="${stroke}" font-family="sans-serif" font-size="11">${n.impact.toUpperCase()} (${n.impactScore}) · +${n.additions} -${n.deletions}</text>
        </g>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}">
      <rect x="${minX}" y="${minY}" width="100%" height="100%" fill="#0B0F17" />
      ${edgePaths}
      ${nodeBoxes}
    </svg>`;
}
