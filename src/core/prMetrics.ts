import { stripNonCode } from './diffParser.ts';
import type { StoryboardGraph } from './types.ts';

export interface PrHealthReport {
  sizeGrade: 'S' | 'M' | 'L' | 'XL';
  /** Branch points in added lines minus those in removed lines. */
  complexityDelta: number;
  breakingSignatureNodes: string[];
  untestedFiles: string[];
  healthScore: number;
  summaryBadges: Array<{ label: string; tone: 'good' | 'warn' | 'bad' }>;
}

const SOURCE_RE = /\.(?:[cm]?[jt]sx?|py|rs|go)$/;
const TEST_RE = /(?:^|[./_-])(?:tests?|spec)(?:[._-]|$)|(?:^|\/)(?:tests?|__tests__|spec)\//i;

/** Decision points as in McCabe's count: branches, loops, handlers, ternaries and short-circuit operators. */
export function countBranches(line: string, filePath: string): number {
  const code = stripNonCode(line);
  if (filePath.endsWith('.py')) return code.match(/\b(?:if|elif|for|while|except|and|or)\b/g)?.length ?? 0;
  const ternary = filePath.endsWith('.rs') || filePath.endsWith('.go') ? /(?!)/g : /\?(?![?.:,)=\]])(?<!\?\?)/g;
  return (code.match(/\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?/g)?.length ?? 0) + (code.match(ternary)?.length ?? 0);
}

export function computePrMetrics(graph: StoryboardGraph): PrHealthReport {
  const totalChurn = graph.stats.additions + graph.stats.deletions;
  const sizeGrade: PrHealthReport['sizeGrade'] =
    totalChurn <= 50 ? 'S' : totalChurn <= 180 ? 'M' : totalChurn <= 450 ? 'L' : 'XL';

  const isTest = (path: string) => TEST_RE.test(path);
  let complexityDelta = 0;
  for (const f of graph.files) {
    if (!SOURCE_RE.test(f.path) || isTest(f.path)) continue;
    for (const line of f.hunks.flatMap((h) => h.lines)) {
      if (line.type === 'add') complexityDelta += countBranches(line.content, f.path);
      else if (line.type === 'del') complexityDelta -= countBranches(line.content, f.path);
    }
  }

  // An exported declaration that changed, or that is gone and was not moved to another file.
  const added = new Set(graph.nodes.filter((n) => n.newSignature !== undefined).map((n) => n.name));
  const breakingSignatureNodes = graph.nodes
    .filter((n) => n.exported && !isTest(n.filePath) && n.oldSignature !== undefined)
    .filter((n) => (n.newSignature === undefined ? !added.has(n.name) : n.newSignature !== n.oldSignature))
    .map((n) => n.name);

  const testText = graph.files
    .filter((f) => isTest(f.path))
    .map((f) => `${f.path}\n${f.hunks.flatMap((h) => h.lines.filter((l) => l.type !== 'del').map((l) => l.content)).join('\n')}`)
    .join('\n')
    .toLowerCase();
  const sources = graph.files.filter((f) => SOURCE_RE.test(f.path) && !isTest(f.path) && f.status !== 'deleted' && f.additions + f.deletions > 0);
  const untestedFiles = sources
    .map((f) => f.path)
    .filter((path) => {
      const stem = (path.split('/').pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_$]+/g, '.');
      return !new RegExp(`(?<![a-z0-9])${stem.replace(/\$/g, '\\$')}(?![a-z0-9])`).test(testText);
    });

  let score = 100;
  if (sizeGrade === 'XL') score -= 18;
  else if (sizeGrade === 'L') score -= 8;
  score -= Math.min(24, breakingSignatureNodes.length * 8);
  score -= Math.min(20, untestedFiles.length * 4);
  if (complexityDelta > 8) score -= 10;

  const summaryBadges: PrHealthReport['summaryBadges'] = [
    { label: `Size ${sizeGrade} (${totalChurn} lines)`, tone: sizeGrade === 'S' || sizeGrade === 'M' ? 'good' : 'warn' },
    { label: `Branches ${complexityDelta >= 0 ? '+' : ''}${complexityDelta}`, tone: complexityDelta <= 4 ? 'good' : complexityDelta <= 10 ? 'warn' : 'bad' },
    { label: `${breakingSignatureNodes.length} exported signature change(s)`, tone: breakingSignatureNodes.length ? 'bad' : 'good' },
    sources.length === 0
      ? { label: 'No source files', tone: 'good' }
      : untestedFiles.length > 0
        ? { label: `${untestedFiles.length} file(s) not named in a changed test`, tone: 'warn' }
        : { label: 'Changed tests name every source file', tone: 'good' },
  ];

  return { sizeGrade, complexityDelta, breakingSignatureNodes, untestedFiles, healthScore: score, summaryBadges };
}
