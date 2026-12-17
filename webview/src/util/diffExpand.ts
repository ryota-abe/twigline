import type { DiffHunk, DiffLine, FileDiff } from '../../../shared/protocol';

// Showing the unchanged lines a diff leaves out between its hunks (and before the first and after the last).
// The lines in a gap are the same on both sides, so they are taken from the new side of the file.

/** First line number (1-based) a hunk covers on one side. A hunk with no lines on that side starts after the given line */
function startOf(start: number, count: number): number {
  return count > 0 ? start : start + 1;
}

/** The hidden lines before hunk index (index === hunks.length: after the last hunk), as new-side line numbers [from, to] inclusive */
export function gapBefore(diff: FileDiff, index: number, newLineCount?: number): { from: number; to: number; oldOffset: number } | null {
  const hunks = diff.hunks;
  const prev = index > 0 ? hunks[index - 1] : undefined;
  const from = prev ? startOf(prev.newStart, prev.newLines) + prev.newLines : 1;
  const fromOld = prev ? startOf(prev.oldStart, prev.oldLines) + prev.oldLines : 1;
  let to: number;
  if (index < hunks.length) {
    const h = hunks[index];
    to = startOf(h.newStart, h.newLines) - 1;
  } else {
    if (newLineCount === undefined) return null;
    to = newLineCount;
  }
  if (to < from) return null;
  return { from, to, oldOffset: fromOld - from };
}

function header(h: Pick<DiffHunk, 'oldStart' | 'oldLines' | 'newStart' | 'newLines'>, rest: string): string {
  const side = (start: number, n: number) => (n === 1 ? `${start}` : `${start},${n}`);
  return `@@ -${side(h.oldStart, h.oldLines)} +${side(h.newStart, h.newLines)} @@${rest}`;
}

function restOf(headerText: string): string {
  const m = /^@@ [^@]* @@(.*)$/.exec(headerText);
  return m ? m[1] : '';
}

/**
 * The diff with the gap before hunk index filled with the unchanged lines (newLines: every line of the new side of the file).
 * The filled lines get ids above every existing id; hunks the gap separated are joined into one
 */
export function expandGap(diff: FileDiff, index: number, newLines: readonly string[]): FileDiff {
  const gap = gapBefore(diff, index, newLines.length);
  if (!gap) return diff;
  let nextId = 0;
  for (const h of diff.hunks) for (const l of h.lines) nextId = Math.max(nextId, l.id + 1);
  const filled: DiffLine[] = [];
  for (let n = gap.from; n <= gap.to && n - 1 < newLines.length; n++) {
    filled.push({ id: nextId++, kind: ' ', oldNo: n + gap.oldOffset, newNo: n, text: newLines[n - 1] });
  }
  if (filled.length === 0) return diff;
  const hunks = diff.hunks.slice();
  const prev = index > 0 ? hunks[index - 1] : undefined;
  const next = index < hunks.length ? hunks[index] : undefined;
  const lines = [...(prev?.lines ?? []), ...filled, ...(next?.lines ?? [])];
  const first = prev ?? next;
  const oldStart = prev ? startOf(prev.oldStart, prev.oldLines) : gap.from + gap.oldOffset;
  const newStart = prev ? startOf(prev.newStart, prev.newLines) : gap.from;
  const oldCount = lines.filter((l) => l.kind !== '+').length;
  const newCount = lines.filter((l) => l.kind !== '-').length;
  const merged: DiffHunk = {
    index: first?.index ?? 0,
    oldStart,
    oldLines: oldCount,
    newStart,
    newLines: newCount,
    header: header({ oldStart, oldLines: oldCount, newStart, newLines: newCount }, first ? restOf(first.header) : ''),
    lines,
  };
  const startAt = prev ? index - 1 : index;
  const removeCount = (prev ? 1 : 0) + (next ? 1 : 0);
  hunks.splice(startAt, removeCount, merged);
  return { ...diff, hunks: hunks.map((h, i) => ({ ...h, index: i })) };
}
