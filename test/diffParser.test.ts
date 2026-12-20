import { describe, expect, it } from 'vitest';
import { buildStoryboardGraph, parseUnifiedDiff } from '../src/core/diffParser.ts';
import { DEMO_FEATURE_DIFF, DEMO_POLYGLOT_DIFF, DEMO_UNIFIED_DIFF } from '../src/core/demoDataset.ts';

describe('diffcanvas parser & impact graph', () => {
  it('parses unified diff files, hunks, and imports', () => {
    const files = parseUnifiedDiff(DEMO_UNIFIED_DIFF);
    expect(files.length).toBe(8);
    expect(files.find((f) => f.path === 'src/auth/keyring.ts')?.status).toBe('added');
    expect(files.find((f) => f.path === 'src/auth/verifyToken.ts')?.imports).toContain('./keyring');
  });

  it('links cross-file caller/callee edges and computes high impact on shared auth symbols', () => {
    const graph = buildStoryboardGraph(DEMO_UNIFIED_DIFF, { isDemo: true });
    expect(graph.nodes.length).toBeGreaterThanOrEqual(7);
    expect(graph.edges.length).toBeGreaterThanOrEqual(5);

    const verifyNode = graph.nodes.find((n) => n.name === 'verifySessionToken');
    expect(verifyNode).toBeDefined();
    expect(verifyNode!.fanIn).toBeGreaterThanOrEqual(1);
    expect(verifyNode!.impact).toBe('high');
  });

  it('supports worker concurrency refactor diff preset', () => {
    const graph = buildStoryboardGraph(DEMO_FEATURE_DIFF, { isDemo: true });
    expect(graph.stats.filesChanged).toBe(3);
    expect(graph.nodes.some((n) => n.name === 'BoundedCache')).toBe(true);
    expect(graph.edges.some((e) => e.kind === 'calls' || e.kind === 'imports')).toBe(true);
  });

  it('extracts Rust, Python, and TypeScript symbols and cross-language calls', () => {
    const graph = buildStoryboardGraph(DEMO_POLYGLOT_DIFF, { isDemo: true });
    expect(graph.stats.filesChanged).toBe(4);
    expect(graph.nodes.some((n) => n.name === 'schedule_wave')).toBe(true);
    expect(graph.nodes.some((n) => n.name === 'dispatch_jobs')).toBe(true);
    expect(graph.nodes.some((n) => n.name === 'postBatchRun')).toBe(true);
    expect(graph.edges.length).toBeGreaterThanOrEqual(3);
  });

  it('handles empty diffs safely without throwing', () => {
    const graph = buildStoryboardGraph('', { rangeLabel: 'empty' });
    expect(graph.nodes).toHaveLength(0);
    expect(graph.edges).toHaveLength(0);
    expect(graph.stats.filesChanged).toBe(0);
  });
});

describe('parseUnifiedDiff hunk boundaries', () => {
  it('does not turn the trailing newline of a diff into a phantom context line', () => {
    const files = parseUnifiedDiff('diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n');
    expect(files[0].hunks[0].lines.map((l) => l.type)).toEqual(['del', 'add']);
  });

  it('treats a removed line that looks like a file header as a deletion inside the hunk', () => {
    const diff = [
      'diff --git a/q.sql b/q.sql',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,2 +1,1 @@',
      '-- a/legacy note',
      ' SELECT 1;',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    const [file] = parseUnifiedDiff(diff);
    expect(file.deletions).toBe(1);
    expect(file.hunks[0].lines).toEqual([
      { type: 'del', oldLine: 1, newLine: null, content: '- a/legacy note' },
      { type: 'context', oldLine: 2, newLine: 1, content: 'SELECT 1;' },
    ]);
  });

  it('keeps blank context lines that are inside the hunk counts', () => {
    const [file] = parseUnifiedDiff('diff --git a/m.md b/m.md\n--- a/m.md\n+++ b/m.md\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n');
    expect(file.hunks[0].lines.map((l) => l.type)).toEqual(['context', 'context', 'del', 'add']);
  });
});
