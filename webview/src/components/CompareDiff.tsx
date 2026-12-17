import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import type { DiffHunk, DiffLine, FileDiff } from '../../../shared/protocol';
import { t } from '../i18n';
import { useStore } from '../store/store';
import { useSyntax } from '../syntax/highlighter';
import type { Tok } from '../syntax/tokens';
import { gapBefore } from '../util/diffExpand';
import { cx } from '../util/format';
import { splitRows } from '../util/splitDiff';
import { Code, useWordDiff } from './DiffView';
import { Empty, Icon } from './ui';

// Diffs in the Compare tab: side by side (long lines wrap) or in one column. Nothing here stages lines (that stays in the
// one-column diff of the Uncommitted Changes tab). Between hunks, a row tells how many lines are left out; pressing it shows them.
// With view set, the file is shown as plain content (every line unchanged, one column, no gap rows).

const LINE_HEIGHT = 20;

type GapRow = { kind: 'gap'; index: number; count: number | null };
type URow = GapRow | { kind: 'hunk'; hunk: DiffHunk } | { kind: 'line'; line: DiffLine };
type SRow = GapRow | { kind: 'hunk'; hunk: DiffHunk } | { kind: 'pair'; left?: DiffLine; right?: DiffLine };

interface Props {
  diff: FileDiff;
  layout: 'split' | 'unified';
  /** Plain file content (one column, only new line numbers, no gap rows) */
  view?: boolean;
  /** Show the lines left out before hunk index (index === hunks.length: after the last hunk) */
  onExpand?: (index: number) => void;
  /** Line count of the new side when known (for the gap after the last hunk) */
  newLineCount?: number;
  /** Shown above the lines (the file name and buttons) */
  header?: ReactNode;
}

function gapRow(diff: FileDiff, index: number, newLineCount: number | undefined): GapRow | null {
  const g = gapBefore(diff, index, newLineCount);
  return g ? { kind: 'gap', index, count: g.to - g.from + 1 } : null;
}

export function CompareDiff(p: Props) {
  const { diff } = p;
  const syntaxEnabled = useStore((s) => s.config?.syntaxHighlight ?? true);
  const syntax = useSyntax(diff, syntaxEnabled);
  const words = useWordDiff(diff);
  const expandable = !!p.onExpand && !p.view;

  let body: ReactNode;
  if (diff.image) {
    body = (
      <div className="diff-image">
        <figure>
          <figcaption>{t('diff.before')}</figcaption>
          {diff.image.before ? <img src={diff.image.before} alt={t('diff.before')} /> : <div className="dim">{t('diff.noImage')}</div>}
        </figure>
        <figure>
          <figcaption>{t('diff.after')}</figcaption>
          {diff.image.after ? <img src={diff.image.after} alt={t('diff.after')} /> : <div className="dim">{t('diff.noImage')}</div>}
        </figure>
      </div>
    );
  } else if (diff.binary) {
    body = <Empty icon="file-binary">{t('diff.binary')}</Empty>;
  } else if (diff.hunks.length === 0) {
    body = <Empty icon={p.view ? 'file' : 'check'}>{p.view ? t('compare.emptyFile') : diff.fileMode === 'modeChange' ? t('diff.modeChange') : t('diff.noChanges')}</Empty>;
  } else if (p.layout === 'split' && !p.view) {
    body = <SplitBody diff={diff} syntax={syntax} words={words} onExpand={expandable ? p.onExpand : undefined} newLineCount={p.newLineCount} />;
  } else {
    body = <UnifiedBody diff={diff} syntax={syntax} words={words} view={p.view} onExpand={expandable ? p.onExpand : undefined} newLineCount={p.newLineCount} />;
  }
  return (
    <div className="diff compare-diff">
      {p.header}
      {body}
    </div>
  );
}

interface BodyProps {
  diff: FileDiff;
  syntax: Map<number, Tok[]> | null;
  words: (line: DiffLine) => { text: string; changed: boolean }[] | undefined;
  onExpand?: (index: number) => void;
  newLineCount?: number;
  view?: boolean;
}

function Gap({ row, onExpand }: { row: GapRow; onExpand?: (index: number) => void }) {
  return (
    <button type="button" className="gap-btn" onClick={() => onExpand?.(row.index)} disabled={!onExpand}>
      <Icon name="unfold" />
      {row.count === null ? t('compare.gapMore') : t('compare.gap', String(row.count))}
    </button>
  );
}

function UnifiedBody(p: BodyProps) {
  const { diff } = p;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo<URow[]>(() => {
    const out: URow[] = [];
    diff.hunks.forEach((h, i) => {
      const g = p.onExpand ? gapRow(diff, i, undefined) : null;
      if (g) out.push(g);
      else if (!p.view) out.push({ kind: 'hunk', hunk: h });
      for (const l of h.lines) out.push({ kind: 'line', line: l });
    });
    if (p.onExpand) {
      const tail = gapRow(diff, diff.hunks.length, p.newLineCount);
      if (tail) out.push(tail);
    }
    return out;
  }, [diff, p.onExpand, p.view, p.newLineCount]);
  const maxChars = useMemo(() => {
    let m = 0;
    for (const h of diff.hunks) for (const l of h.lines) if (l.text.length > m) m = l.text.length;
    return Math.min(m, 2000);
  }, [diff]);
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => LINE_HEIGHT, overscan: 30 });
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [diff.path, diff.diffId]);

  return (
    <div className={cx('diff-scroll', p.view && 'view')} ref={scrollRef} tabIndex={0} role="table" aria-label={diff.path}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative', minWidth: `calc(${maxChars}ch + ${p.view ? 80 : 140}px)` }}>
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          const style = { transform: `translateY(${vi.start}px)` };
          if (row.kind === 'gap') {
            return (
              <div key={`g${row.index}`} className="hk gap" style={style} role="row">
                <Gap row={row} onExpand={p.onExpand} />
              </div>
            );
          }
          if (row.kind === 'hunk') {
            return (
              <div key={`h${row.hunk.index}`} className="hk" style={style} role="row">
                <span className="hk-text">{row.hunk.header}</span>
              </div>
            );
          }
          const l = row.line;
          const segs = l.kind === ' ' ? undefined : p.words(l);
          return (
            <div key={`l${l.id}`} className={cx('dl', p.view && 'view', l.kind === '+' && 'add', l.kind === '-' && 'del')} style={style} role="row">
              {!p.view && <span className="ln">{l.oldNo ?? ''}</span>}
              <span className="ln">{l.newNo ?? ''}</span>
              {!p.view && <span className="sign">{l.kind === ' ' ? '' : l.kind === '-' ? '−' : '+'}</span>}
              <span className="code">
                <Code text={l.text} toks={p.syntax?.get(l.id)} words={segs} />
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SplitBody(p: BodyProps) {
  const { diff } = p;
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo<SRow[]>(() => {
    const out: SRow[] = [];
    const base = splitRows(diff.hunks);
    let hunkIndex = 0;
    for (const r of base) {
      if (r.kind === 'hunk') {
        const g = p.onExpand ? gapRow(diff, hunkIndex, undefined) : null;
        if (g) out.push(g);
        else out.push({ kind: 'hunk', hunk: r.hunk });
        hunkIndex++;
      } else {
        out.push({ kind: 'pair', left: r.left, right: r.right });
      }
    }
    if (p.onExpand) {
      const tail = gapRow(diff, diff.hunks.length, p.newLineCount);
      if (tail) out.push(tail);
    }
    return out;
  }, [diff, p.onExpand, p.newLineCount]);
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => LINE_HEIGHT, overscan: 20 });
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [diff.path, diff.diffId]);

  const cell = (l: DiffLine | undefined, side: 'left' | 'right') => {
    if (!l) return <div className={cx('sd-cell', 'blank', side)} />;
    const changed = l.kind !== ' ';
    const segs = changed ? p.words(l) : undefined;
    return (
      <div className={cx('sd-cell', side, l.kind === '+' && 'add', l.kind === '-' && 'del')}>
        <span className="ln">{(side === 'left' ? l.oldNo : l.newNo) ?? ''}</span>
        <span className="code">
          <Code text={l.text} toks={p.syntax?.get(l.id)} words={segs} />
        </span>
      </div>
    );
  };

  return (
    <div className="diff-scroll split" ref={scrollRef} tabIndex={0} role="table" aria-label={diff.path}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((vi) => {
          const row = rows[vi.index];
          const common = { 'data-index': vi.index, ref: virtualizer.measureElement, style: { transform: `translateY(${vi.start}px)` } };
          if (row.kind === 'gap') {
            return (
              <div key={`g${row.index}`} className="sd-row hk gap" role="row" {...common}>
                <Gap row={row} onExpand={p.onExpand} />
              </div>
            );
          }
          if (row.kind === 'hunk') {
            return (
              <div key={`h${row.hunk.index}`} className="sd-row hk" role="row" {...common}>
                <span className="hk-text">{row.hunk.header}</span>
              </div>
            );
          }
          return (
            <div key={`p${row.left?.id ?? ''}-${row.right?.id ?? ''}`} className="sd-row" role="row" {...common}>
              {cell(row.left, 'left')}
              {cell(row.right, 'right')}
            </div>
          );
        })}
      </div>
    </div>
  );
}
