import type { DiffLine } from './types.ts';

export interface SplitRow {
  oldLn: number | null;
  oldText: string;
  oldType: 'del' | 'context' | 'empty';
  newLn: number | null;
  newText: string;
  newType: 'add' | 'context' | 'empty';
}

/** Side-by-side rows: the n-th removed line of a block stands next to its n-th added line. */
export function pairSplitLines(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let next = 0; // first row of the current block that has no added line yet
  for (const l of lines) {
    if (l.type === 'context') {
      rows.push({ oldLn: l.oldLine, oldText: l.content, oldType: 'context', newLn: l.newLine, newText: l.content, newType: 'context' });
      next = rows.length;
    } else if (l.type === 'del') {
      rows.push({ oldLn: l.oldLine, oldText: l.content, oldType: 'del', newLn: null, newText: '', newType: 'empty' });
    } else if (next < rows.length) {
      Object.assign(rows[next++], { newLn: l.newLine, newText: l.content, newType: 'add' });
    } else {
      rows.push({ oldLn: null, oldText: '', oldType: 'empty', newLn: l.newLine, newText: l.content, newType: 'add' });
      next = rows.length;
    }
  }
  return rows;
}
