import type { DiffHunk, DiffLine } from '../../../shared/protocol';

// Rows of a side-by-side diff: unchanged lines on both sides, and each run of deleted lines paired with the added lines
// that follow it (the first deleted line beside the first added line, and so on; the longer run has empty cells beside it).

export type SplitRow = { kind: 'hunk'; hunk: DiffHunk } | { kind: 'line'; hunk: DiffHunk; left?: DiffLine; right?: DiffLine };

export function splitRows(hunks: readonly DiffHunk[]): SplitRow[] {
  const out: SplitRow[] = [];
  for (const h of hunks) {
    out.push({ kind: 'hunk', hunk: h });
    const ls = h.lines;
    let i = 0;
    while (i < ls.length) {
      const l = ls[i];
      if (l.kind === ' ') {
        out.push({ kind: 'line', hunk: h, left: l, right: l });
        i++;
        continue;
      }
      const dels: DiffLine[] = [];
      while (i < ls.length && ls[i].kind === '-') dels.push(ls[i++]);
      const adds: DiffLine[] = [];
      while (i < ls.length && ls[i].kind === '+') adds.push(ls[i++]);
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k++) out.push({ kind: 'line', hunk: h, left: dels[k], right: adds[k] });
    }
  }
  return out;
}
