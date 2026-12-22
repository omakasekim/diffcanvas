import { describe, expect, it } from 'vitest';
import { buildStoryboardGraph } from '../src/core/diffParser.ts';
import { buildStoryboardSvg } from '../src/core/svgExport.ts';

const RUST_GENERIC = [
  'diff --git a/src/a&b/wrap.rs b/src/a&b/wrap.rs',
  '--- a/src/a&b/wrap.rs',
  '+++ b/src/a&b/wrap.rs',
  '@@ -10,2 +10,3 @@ impl<T> Display for Wrapper<T> {',
  '     let x = 1;',
  '+    let y = x + 1;',
  '     let z = 2;',
].join('\n');

describe('SVG export', () => {
  it('escapes symbol names and paths so the export stays well-formed XML', () => {
    const g = buildStoryboardGraph(RUST_GENERIC);
    expect(g.nodes[0].name).toContain('<T>');
    const svg = buildStoryboardSvg(g.nodes, g.edges);
    expect(svg).not.toMatch(/<T>/);
    expect(svg).toContain('impl&lt;T&gt; Display for Wrapper&lt;T&gt;');
    expect(svg).toContain('src/a&amp;b/wrap.rs');
    // Every "<" in the document must start a tag.
    expect(svg.match(/<(?![a-z/])/g)).toBeNull();
    expect(svg.match(/&(?!(amp|lt|gt|quot|apos);)/g)).toBeNull();
  });
});
