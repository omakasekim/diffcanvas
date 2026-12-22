import { describe, expect, it } from 'vitest';
import { buildStoryboardGraph, countIdentifierCalls } from '../src/core/diffParser.ts';
import { DEMO_FEATURE_DIFF, DEMO_POLYGLOT_DIFF, DEMO_UNIFIED_DIFF } from '../src/core/demoDataset.ts';

/** Reference: the original pairwise regex scan over every (caller, callee) pair. */
function referenceCallEdges(raw: string): string[] {
  const g = buildStoryboardGraph(raw);
  const out: string[] = [];
  for (const src of g.nodes) {
    const lines = src.hunks.flatMap((h) => h.lines);
    for (const dst of g.nodes) {
      if (src.id === dst.id || dst.kind === 'module') continue;
      if (countIdentifierCalls(lines, dst.name) > 0) out.push(`${src.id}->${dst.id}:calls`);
    }
  }
  return out;
}

function callEdges(raw: string): string[] {
  return buildStoryboardGraph(raw).edges.filter((e) => e.kind === 'calls').map((e) => e.id);
}

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const NAMES = ['loadUser', 'load', 'User', 'saveAll', '$fetch', 'run_job', 'Ab1', 'x9y', 'go_', '_priv'];
const GLUE = ['(', ' (', ',', ')', '.', ' ', '', 'x', '$', '\t(', '_', '9', '=>', '  ,'];

function randomDiff(r: () => number): string {
  const parts: string[] = [];
  const files = 1 + Math.floor(r() * 4);
  for (let f = 0; f < files; f++) {
    const path = `src/m${f}.ts`;
    parts.push(`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`);
    const hunks = 1 + Math.floor(r() * 3);
    for (let h = 0; h < hunks; h++) {
      const body: string[] = [];
      const n = NAMES[Math.floor(r() * NAMES.length)];
      body.push(`+export function ${n}${h}${f}(a) {`);
      body.push(`+const ${n} = (b) => b;`);
      const lines = 2 + Math.floor(r() * 6);
      for (let i = 0; i < lines; i++) {
        let text = '';
        const tokens = 1 + Math.floor(r() * 5);
        for (let t = 0; t < tokens; t++) {
          text += GLUE[Math.floor(r() * GLUE.length)] + NAMES[Math.floor(r() * NAMES.length)] + GLUE[Math.floor(r() * GLUE.length)];
        }
        body.push(`${r() < 0.2 ? '-' : r() < 0.5 ? ' ' : '+'}${text}`);
      }
      const adds = body.filter((l) => !l.startsWith('-')).length;
      const dels = body.filter((l) => !l.startsWith('+')).length;
      parts.push(`@@ -${h * 20 + 1},${dels} +${h * 20 + 1},${adds} @@`, ...body);
    }
  }
  return parts.join('\n');
}

describe('call-edge linking', () => {
  it('matches the pairwise regex reference on the demo diffs', () => {
    for (const raw of [DEMO_UNIFIED_DIFF, DEMO_FEATURE_DIFF, DEMO_POLYGLOT_DIFF]) {
      expect(callEdges(raw)).toEqual(referenceCallEdges(raw));
    }
  });

  it('matches the pairwise regex reference on 400 random diffs', () => {
    const r = rng(1222);
    for (let i = 0; i < 400; i++) {
      const raw = randomDiff(r);
      expect(callEdges(raw), raw).toEqual(referenceCallEdges(raw));
    }
  });
});
