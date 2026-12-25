import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ChangedFile, FileStatusCode, RefInfo } from '../../../shared/protocol';
import { t } from '../i18n';
import { saveUi, setDiffOpts } from '../store/actions';
import {
  changedFiles,
  closePicker,
  contentAsDiff,
  defaultBase,
  expandHunkGap,
  fetchForCompare,
  knownLineCount,
  leftSha,
  nearestFirst,
  sideNames,
  openBaseVersion,
  openCompare,
  openDiffTab,
  openPath,
  openTargetVersion,
  browseFiles,
  selectCommit,
  selectPath,
  setBase,
  setListMode,
  setMode,
  setQuery,
  setWholeFile,
  showPicker,
  shownSha,
  useCompare,
} from '../store/compare';
import { useStore } from '../store/store';
import { basename, cx, dirname, formatDate, shortSha, statusLabel } from '../util/format';
import { fuzzyFilter, type FuzzyMatch } from '../util/fuzzy';
import { buildTree, flattenTree } from '../util/tree';
import { CompareDiff } from './CompareDiff';
import { useAheadBehind } from './dialogs/Dialog';
import { PrChip, prOf } from './PullRequest';
import { Button, Empty, Icon, IconButton, MenuButton, MenuItem, PathLabel, Splitter, Spinner, vsContext } from './ui';

// The Compare tab. Top: the branch looked at (pressing it goes back to choosing one), the branch it is compared with, how, and when
// the remotes were last fetched. Under it, the commits only the branch has; then the files on the left and the diff or file on the right.

export function CompareView() {
  const sel = useCompare((s) => s.sel);
  const picking = useCompare((s) => s.picking);
  if (picking || !sel) return <TargetPicker />;
  return <CompareMain />;
}

// ---------------------------------------------------------------------------
// Choosing the branch to look at
// ---------------------------------------------------------------------------

function useBranchRefs(): RefInfo[] {
  const refs = useStore((s) => s.snapshot?.refs);
  return useMemo(() => {
    const all = refs ?? [];
    const order = { head: 0, remote: 1, tag: 2 } as const;
    // origin/HEAD is not a branch of its own
    return all.filter((r) => !(r.kind === 'remote' && r.name.endsWith('/HEAD'))).sort((a, b) => order[a.kind] - order[b.kind]);
  }, [refs]);
}

function refIcon(r: RefInfo): string {
  return r.kind === 'tag' ? 'tag' : r.kind === 'remote' ? 'cloud' : 'git-branch';
}

function TargetPicker() {
  const sel = useCompare((s) => s.sel);
  const refs = useBranchRefs();
  const prs = useStore((s) => s.pullRequests);
  const [query, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const items = useMemo(() => fuzzyFilter(refs, query, (r) => r.name), [refs, query]);
  const [cursor, setCursor] = useState(0);
  useEffect(() => setCursor(0), [query]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setCursor((c) => Math.min(items.length - 1, c + 1));
    else if (e.key === 'ArrowUp') setCursor((c) => Math.max(0, c - 1));
    else if (e.key === 'Enter' && items[cursor]) void openCompare(items[cursor].item.name);
    else if (e.key === 'Escape' && sel) closePicker();
    else return;
    e.preventDefault();
  };

  return (
    <div className="compare-picker">
      <div className="compare-picker-head">
        <span className="compare-picker-title">{t('compare.pick.title')}</span>
        <span className="spacer" />
        {sel && (
          <Button small icon="arrow-left" onClick={closePicker}>
            {t('compare.pick.back')}
          </Button>
        )}
      </div>
      <div className="search-box compare-picker-search">
        <Icon name="search" />
        <input
          ref={inputRef}
          className="search"
          value={query}
          placeholder={t('compare.pick.filter')}
          aria-label={t('compare.pick.filter')}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKey}
        />
      </div>
      <div className="compare-picker-list" role="listbox">
        {items.length === 0 && <div className="list-empty small">{t('side.filterNone')}</div>}
        {items.map(({ item: r, match }, i) => {
          const pr = prOf(prs, r);
          const base = defaultBase(r.name);
          // Branches, remote branches and tags are set apart by a gap (only while the list is in that order, not while filtering)
          const kindBreak = !query && i > 0 && items[i - 1].item.kind !== r.kind;
          return (
            <div
              key={r.fullName}
              className={cx('picker-row', i === cursor && 'cursor', kindBreak && 'kind-break')}
              role="option"
              aria-selected={i === cursor}
              onMouseEnter={() => setCursor(i)}
              onClick={() => void openCompare(r.name)}
              title={base ? t('compare.pick.rowTitle', r.name, base) : t('compare.pick.rowTitleNone', r.name)}
            >
              <Icon name={refIcon(r)} />
              <span className="picker-main">
                <span className="name">
                  <Highlighted text={r.name} positions={match.positions} />
                </span>
                {pr && <PrChip pr={pr} refName={r.fullName} />}
              </span>
              <span className="picker-base">{base ? `← ${base}` : t('compare.noBaseShort')}</span>
              <Button
                small
                icon="files"
                className="picker-browse ghost"
                onClick={(e) => {
                  e.stopPropagation();
                  void browseFiles(r.name);
                }}
              >
                {t('compare.pick.browse')}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Text with the characters a search matched in bold (positions: indexes into text) */
function Highlighted({ text, positions, offset = 0 }: { text: string; positions: readonly number[]; offset?: number }) {
  if (positions.length === 0) return <>{text}</>;
  const set = new Set(positions);
  const out: ReactNode[] = [];
  let run = '';
  let on = false;
  const flush = (key: number) => {
    if (!run) return;
    out.push(on ? <b key={key} className="hl">{run}</b> : run);
    run = '';
  };
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i + offset);
    if (hit !== on) {
      flush(i);
      on = hit;
    }
    run += text[i];
  }
  flush(text.length);
  return <>{out}</>;
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

function CompareMain() {
  const commitsHeight = useStore((s) => s.ui.compareCommitsHeight);
  const listWidth = useStore((s) => s.ui.compareListWidth);
  const hasBase = useCompare((s) => !!s.result?.base);
  const loading = useCompare((s) => s.loading && !s.result);
  return (
    <div className="compare-view">
      <CompareBar />
      {loading ? (
        <Empty>
          <Spinner /> {t('loading')}
        </Empty>
      ) : (
        <>
          {hasBase && (
            <>
              <div className="compare-commits" style={{ height: commitsHeight }}>
                <CommitList />
              </div>
              <Splitter direction="column" value={commitsHeight} min={60} max={600} onChange={(v) => saveUi({ compareCommitsHeight: v })} />
            </>
          )}
          <div className="compare-body" style={{ gridTemplateColumns: `${listWidth}px 4px minmax(0, 1fr)` }}>
            <FilePane />
            <Splitter direction="row" value={listWidth} min={160} max={900} onChange={(v) => saveUi({ compareListWidth: v })} />
            <RightPane />
          </div>
        </>
      )}
    </div>
  );
}

function agoText(seconds: number | undefined): string {
  if (!seconds) return t('compare.fetch.never');
  const min = Math.floor((Date.now() / 1000 - seconds) / 60);
  if (min < 1) return t('compare.fetch.justNow');
  if (min < 60) return t('compare.fetch.minutes', String(min));
  const h = Math.floor(min / 60);
  if (h < 24) return t('compare.fetch.hours', String(h));
  return t('compare.fetch.days', String(Math.floor(h / 24)));
}

/** Re-renders now and then, so "N minutes ago" stays right */
function useTick(ms: number): void {
  const [, setN] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

function CompareBar() {
  const sel = useCompare((s) => s.sel)!;
  const result = useCompare((s) => s.result);
  const loading = useCompare((s) => s.loading);
  const busy = useStore((s) => s.busy.length > 0);
  useTick(30_000);
  return (
    <div className="compare-bar">
      <button type="button" className="compare-ref target" onClick={showPicker} title={t('compare.targetTitle')}>
        <Icon name="git-branch" />
        <span className="ellipsis">{sel.target}</span>
      </button>
      <Icon name="arrow-right" className="compare-arrow" />
      <BasePicker />
      {sel.base && (
        <span className="seg" role="radiogroup" aria-label={t('compare.mode')}>
          <button type="button" role="radio" aria-checked={sel.mode === 'mergeBase'} className={cx(sel.mode === 'mergeBase' && 'on')} onClick={() => setMode('mergeBase')} title={t('compare.mode.mergeBaseTitle', sel.target, result?.base?.ref ?? sel.base ?? '')}>
            {t('compare.mode.mergeBase')}
          </button>
          <button type="button" role="radio" aria-checked={sel.mode === 'tips'} className={cx(sel.mode === 'tips' && 'on')} onClick={() => setMode('tips')} title={t('compare.mode.tipsTitle', sel.target, result?.base?.ref ?? sel.base ?? '')}>
            {t('compare.mode.tips')}
          </button>
        </span>
      )}
      {loading && <Spinner small />}
      <span className="spacer" />
      <span className="dim compare-fetched">{t('compare.fetch.last', agoText(result?.lastFetch))}</span>
      <IconButton icon="cloud-download" title={t('compare.fetch.button')} disabled={busy} onClick={fetchForCompare} />
    </div>
  );
}

function BasePicker() {
  const sel = useCompare((s) => s.sel)!;
  const targetSha = useCompare((s) => s.result?.target.sha);
  const all = useBranchRefs();
  const refs = useMemo(() => all.filter((r) => r.name !== sel.target), [all, sel.target]);
  // Counted while the comparison is on screen (one for-each-ref), so the list is already in order when it opens
  const counts = useAheadBehind(targetSha, refs);
  const ordered = useMemo(() => nearestFirst(refs, counts), [refs, counts]);
  const label = sel.base ?? t('compare.noBase');
  return (
    <MenuButton icon={sel.base ? 'git-branch' : 'file'} label={label} title={t('compare.baseTitle')} direction="down" caret>
      {(close) => <BaseList refs={ordered} current={sel.base} close={close} />}
    </MenuButton>
  );
}

function BaseList({ refs, current, close }: { refs: RefInfo[]; current: string | null; close: () => void }) {
  const [query, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);
  const items = useMemo(() => fuzzyFilter(refs, query, (r) => r.name), [refs, query]);
  const [cursor, setCursor] = useState(-1);
  useEffect(() => setCursor(query ? 0 : -1), [query]);
  const pick = (base: string | null) => {
    close();
    setBase(base);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') setCursor((c) => Math.min(items.length - 1, c + 1));
    else if (e.key === 'ArrowUp') setCursor((c) => Math.max(-1, c - 1));
    else if (e.key === 'Enter') pick(cursor < 0 ? null : items[cursor].item.name);
    else return;
    e.preventDefault();
  };
  return (
    <div className="base-list">
      <div className="search-box">
        <Icon name="search" />
        <input ref={inputRef} className="search" value={query} placeholder={t('compare.baseFilter')} aria-label={t('compare.baseFilter')} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} />
      </div>
      <div className="base-list-items" role="listbox">
        {!query && (
          <div className={cx('picker-row', cursor === -1 && 'cursor', current === null && 'current')} role="option" aria-selected={current === null} onClick={() => pick(null)}>
            <Icon name="file" />
            <span className="name">{t('compare.noBase')}</span>
          </div>
        )}
        {items.map(({ item: r, match }, i) => (
          <div key={r.fullName} className={cx('picker-row', i === cursor && 'cursor', r.name === current && 'current')} role="option" aria-selected={r.name === current} onClick={() => pick(r.name)}>
            <Icon name={refIcon(r)} />
            <span className="name">
              <Highlighted text={r.name} positions={match.positions} />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Commits only the target has
// ---------------------------------------------------------------------------

function CommitList() {
  const result = useCompare((s) => s.result)!;
  const commit = useCompare((s) => s.commit);
  const dateFormat = useStore((s) => s.config?.dateFormat ?? 'relative');
  return (
    <div className="compare-commit-list">
      <div className="section-head">
        <span>{t('compare.commits', String(result.ahead), result.target.ref)}</span>
        {result.behind > 0 && <span className="dim">{t('compare.behind', String(result.behind), result.base?.ref ?? '')}</span>}
        <span className="spacer" />
        {commit && (
          <Button small onClick={() => void selectCommit(null)}>
            {t('compare.allCommits')}
          </Button>
        )}
      </div>
      <div className="compare-commit-rows" role="listbox">
        {result.commits.length === 0 && <div className="list-empty small">{t('compare.noCommits', result.target.ref)}</div>}
        {result.commits.map((c) => (
          <div
            key={c.sha}
            className={cx('commit-row-lite', commit === c.sha && 'selected')}
            role="option"
            aria-selected={commit === c.sha}
            onClick={() => void selectCommit(c.sha)}
            title={t('compare.commitTitle')}
            data-vscode-context={vsContext('commit', { sha: c.sha })}
          >
            <span className="sha">{shortSha(c.sha)}</span>
            <span className="subject ellipsis">{c.subject}</span>
            <span className="author dim ellipsis">{c.author}</span>
            <span className="date dim">{formatDate(c.authorTime, dateFormat)}</span>
          </div>
        ))}
        {result.commitsTruncated && <div className="list-empty small">{t('compare.commitsTruncated', String(result.commits.length))}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

interface Entry {
  path: string;
  file?: ChangedFile;
  match?: FuzzyMatch;
  /** Folder row (tree view) */
  folder?: string;
  name?: string;
  depth: number;
}

const ROW_HEIGHT = 22;

function FilePane() {
  const result = useCompare((s) => s.result);
  const listMode = useCompare((s) => s.listMode);
  const query = useCompare((s) => s.query);
  const view = useStore((s) => s.ui.fileView);
  const hasBase = !!result?.base;
  return (
    <div className="compare-files">
      <div className="compare-files-head">
        {hasBase && (
          <span className="seg small" role="radiogroup" aria-label={t('compare.listMode')}>
            <button type="button" role="radio" aria-checked={listMode === 'changed'} className={cx(listMode === 'changed' && 'on')} onClick={() => setListMode('changed')}>
              {t('compare.changedFiles')}
            </button>
            <button type="button" role="radio" aria-checked={listMode === 'all'} className={cx(listMode === 'all' && 'on')} onClick={() => setListMode('all')}>
              {t('compare.allFiles')}
            </button>
          </span>
        )}
        <span className="spacer" />
        <IconButton icon={view === 'tree' ? 'list-flat' : 'list-tree'} title={view === 'tree' ? t('files.list') : t('files.tree')} onClick={() => saveUi({ fileView: view === 'tree' ? 'list' : 'tree' })} />
      </div>
      <div className={cx('search-box', 'compare-file-search', query && 'active')}>
        <Icon name="search" />
        <input className="search" value={query} placeholder={t('compare.fileSearch')} aria-label={t('compare.fileSearch')} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} />
        {query && <IconButton icon="close" title={t('side.filterClear')} onClick={() => setQuery('')} />}
      </div>
      <CompareFileList />
    </div>
  );
}

function CompareFileList() {
  const s = useCompare();
  const view = useStore((st) => st.ui.fileView);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Changed files start with folders open; all files with them closed (a large tree would be long). Remembered per list
  const [toggled, setToggled] = useState<{ key: string; set: Set<string> }>({ key: '', set: new Set() });
  const changed = changedFiles(s);
  const showAll = s.listMode === 'all' || !s.result?.base;
  const byPath = useMemo(() => new Map(changed.map((f) => [f.path, f])), [changed]);
  const allPaths = s.tree?.paths;
  const toggleKey = `${showAll ? 'all' : 'changed'}:${shownSha(s) ?? ''}`;
  const toggledSet = toggled.key === toggleKey ? toggled.set : new Set<string>();

  const entries = useMemo<Entry[]>(() => {
    const paths: string[] = showAll ? (allPaths ?? []) : changed.map((f) => f.path);
    if (s.query.trim()) {
      return fuzzyFilter(paths, s.query, (p) => p)
        .slice(0, 2000)
        .map(({ item, match }) => ({ path: item, file: byPath.get(item), match, depth: 0 }));
    }
    if (view === 'list') return paths.map((p) => ({ path: p, file: byPath.get(p), depth: 0 }));
    const tree = buildTree(paths, (p) => p);
    // Closed folders: in the all-files list every folder is closed unless opened (toggled), otherwise open unless closed
    const collapsed = new Set<string>();
    const walk = (nodes: typeof tree) => {
      for (const n of nodes) {
        if (n.item !== undefined) continue;
        const isToggled = toggledSet.has(n.path);
        if (showAll ? !isToggled : isToggled) collapsed.add(n.path);
        walk(n.children);
      }
    };
    walk(tree);
    return flattenTree(tree, collapsed).map(({ node, depth }) =>
      node.item !== undefined ? { path: node.item, file: byPath.get(node.item), depth } : { path: node.path, folder: node.path, name: node.name, depth },
    );
  }, [showAll, allPaths, changed, byPath, s.query, view, toggledSet]);

  const ordered = useMemo(() => entries.filter((e) => !e.folder).map((e) => e.path), [entries]);
  const selected = useMemo(() => new Set(s.selected), [s.selected]);
  const virtualizer = useVirtualizer({ count: entries.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_HEIGHT, overscan: 20 });

  const toggleFolder = (folder: string) => {
    const next = new Set(toggledSet);
    if (next.has(folder)) next.delete(folder);
    else next.add(folder);
    setToggled({ key: toggleKey, set: next });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (ordered.length === 0) return;
    const cur = s.current ? ordered.indexOf(s.current) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? Math.min(ordered.length - 1, cur + 1) : Math.max(0, cur - 1);
      selectPath(ordered[next], { shift: e.shiftKey }, ordered);
      const idx = entries.findIndex((x) => !x.folder && x.path === ordered[next]);
      if (idx >= 0) virtualizer.scrollToIndex(idx);
    } else if (e.key === 'Enter' && cur >= 0) {
      e.preventDefault();
      openPath(ordered[cur]);
    }
  };

  if (showAll && !allPaths) {
    return (
      <div className="file-list">
        <div className="list-empty small">
          <Spinner small /> {t('loading')}
        </div>
      </div>
    );
  }

  const emptyText = s.query.trim() ? t('compare.noMatch') : showAll ? t('compare.noFiles') : s.commit && !s.commitFiles ? t('loading') : t('compare.noChanges');

  return (
    <div className="file-list compare-file-list" ref={scrollRef} role="listbox" aria-multiselectable tabIndex={0} onKeyDown={onKeyDown}>
      {entries.length === 0 && <div className="list-empty small">{emptyText}</div>}
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((vi) => {
          const e = entries[vi.index];
          const style = { transform: `translateY(${vi.start}px)`, paddingLeft: 6 + e.depth * 14 };
          if (e.folder) {
            const open = showAll ? toggledSet.has(e.folder) : !toggledSet.has(e.folder);
            return (
              <div key={`d:${e.folder}`} className="file-row folder abs" style={style} onClick={() => toggleFolder(e.folder!)}>
                <Icon name={open ? 'chevron-down' : 'chevron-right'} />
                <Icon name="folder" />
                <span className="name">{e.name}</span>
              </div>
            );
          }
          return <FileRow key={e.path} entry={e} style={style} selected={selected.has(e.path)} current={s.current === e.path} tree={view === 'tree' && !s.query.trim()} ordered={ordered} />;
        })}
      </div>
      {s.result?.filesTruncated && !showAll && <div className="list-empty small">{t('compare.filesTruncated', String(changed.length))}</div>}
      {s.tree?.truncated && showAll && <div className="list-empty small">{t('compare.treeTruncated', String(s.tree.paths.length))}</div>}
    </div>
  );
}

function FileRow({ entry, style, selected, current, tree, ordered }: { entry: Entry; style: React.CSSProperties; selected: boolean; current: boolean; tree: boolean; ordered: string[] }) {
  const f = entry.file;
  const path = entry.path;
  const name = basename(path);
  const dir = dirname(path);
  const nameOffset = path.length - name.length;
  const positions = entry.match?.positions ?? [];
  const status: FileStatusCode | undefined = f?.status;
  return (
    <div
      data-path={path}
      className={cx('file-row', 'abs', selected && 'selected', current && 'current')}
      role="option"
      aria-selected={selected}
      style={style}
      data-vscode-context={vsContext('file.compare', { path, twiglineChanged: !!f, twiglineAdded: status === 'A', twiglineDeleted: status === 'D' })}
      onMouseDown={(ev) => {
        if (ev.button === 2) {
          if (!selected) selectPath(path, {}, ordered);
          return;
        }
        if (ev.button !== 0) return;
        selectPath(path, { ctrl: ev.ctrlKey || ev.metaKey, shift: ev.shiftKey }, ordered);
      }}
      onDoubleClick={() => openPath(path)}
      title={f?.oldPath ? `${f.oldPath} → ${path}` : path}
    >
      <span className={cx('st', status && `st-${status.toLowerCase()}`)} title={status ? statusLabel(status) : undefined}>
        {status ?? ''}
      </span>
      <span className="name">
        <Highlighted text={name} positions={positions} offset={nameOffset} />
      </span>
      {!tree && dir && (
        <span className="path">
          <Highlighted text={dir} positions={positions} />
        </span>
      )}
      {f?.oldPath && <span className="path">← {f.oldPath}</span>}
      {f && (
        <span className="num">
          {f.binary ? (
            t('files.binary')
          ) : (
            <>
              {f.additions ? <span className="add">+{f.additions}</span> : null}
              {f.deletions ? <span className="del">−{f.deletions}</span> : null}
            </>
          )}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The diff or the file on the right
// ---------------------------------------------------------------------------

function RightPane() {
  const s = useCompare();
  const layout = useStore((st) => st.ui.compareLayout);
  const ignoreWs = useStore((st) => st.diffOpts.ignoreWhitespace);
  const file = s.current ? changedFiles(s).find((f) => f.path === s.current) : undefined;

  if (!s.current) {
    return (
      <div className="compare-right">
        <Empty icon="file">{s.result?.base ? t('diff.none') : t('compare.pickFile')}</Empty>
      </div>
    );
  }

  if (s.diff && s.diff.path === s.current) {
    const diff = s.diff;
    const header = (
      <div className="diff-head">
        <PathLabel path={diff.path} />
        {file && !file.binary && (
          <span className="num">
            {file.additions ? <span className="add">+{file.additions}</span> : null}
            {file.deletions ? <span className="del">−{file.deletions}</span> : null}
          </span>
        )}
        {ignoreWs && <span className="chip">{t('diff.ignoreWs')}</span>}
        <span className="spacer" />
        {s.paneLoading && <Spinner small />}
        <OpenButtons path={diff.path} file={file} />
        <MenuButton icon="ellipsis" title={t('compare.diffMenu')} align="right" direction="down" menu>
          {(close) => (
            <>
              <MenuItem label={t('compare.layout.split')} checked={layout === 'split'} onSelect={() => (close(), saveUi({ compareLayout: 'split' }))} />
              <MenuItem label={t('compare.layout.unified')} checked={layout === 'unified'} onSelect={() => (close(), saveUi({ compareLayout: 'unified' }))} />
              <div className="popup-sep" role="separator" />
              <MenuItem label={t('compare.wholeFile')} checked={s.wholeFile} onSelect={() => (close(), setWholeFile(!s.wholeFile))} />
              <MenuItem label={t('compare.ignoreWs')} checked={ignoreWs} onSelect={() => (close(), setDiffOpts({ ignoreWhitespace: !ignoreWs }))} />
            </>
          )}
        </MenuButton>
      </div>
    );
    return (
      <div className="compare-right">
        <CompareDiff diff={diff} layout={layout} header={header} onExpand={(i) => void expandHunkGap(i)} newLineCount={knownLineCount(shownSha(s), s.current)} />
        {diff.truncated && <div className="diff-foot">{t('diff.truncated', String(diff.totalLines))}</div>}
      </div>
    );
  }

  if (s.content && s.content.path === s.current) {
    const c = s.content;
    const header = (
      <div className="diff-head">
        <PathLabel path={c.path} />
        <span className="dim">{shortSha(c.sha)}</span>
        <span className="spacer" />
        {s.paneLoading && <Spinner small />}
        <span className="dim enc">{c.encoding}</span>
        {!c.missing && <IconButton icon="go-to-file" title={t('compare.openThisVersion')} onClick={() => openTargetVersion(c.path)} />}
      </div>
    );
    let body: ReactNode;
    if (c.missing) body = <Empty icon="file">{t('compare.missing')}</Empty>;
    else if (c.tooLarge) body = <Empty icon="file">{t('compare.tooLarge')}</Empty>;
    else if (c.image)
      body = (
        <div className="diff-image">
          <img src={c.image} alt={c.path} />
        </div>
      );
    else if (c.binary) body = <Empty icon="file-binary">{t('diff.binary')}</Empty>;
    if (body) {
      return (
        <div className="compare-right">
          <div className="diff compare-diff">
            {header}
            {body}
          </div>
        </div>
      );
    }
    return (
      <div className="compare-right" onDoubleClick={() => openTargetVersion(c.path)}>
        <CompareDiff diff={contentAsDiff(c)} layout="unified" view header={header} />
      </div>
    );
  }

  return (
    <div className="compare-right">
      <Empty>
        <Spinner /> {t('loading')}
      </Empty>
    </div>
  );
}

/** Opening the file in an editor tab: the diff, then the version of the base and the version of the branch in the left / right order of the diff, each a short button */
function OpenButtons({ path, file }: { path: string; file: ChangedFile | undefined }) {
  const left = useCompare((s) => leftSha(s));
  const names = sideNames({
    commit: useCompare((s) => s.commit),
    commitParent: useCompare((s) => s.commitParent),
    result: useCompare((s) => s.result),
    sel: useCompare((s) => s.sel),
  });
  const baseTitle = !names.base
    ? t('compare.openBase')
    : names.splitPoint && left
      ? t('compare.openSplitPoint', names.base, shortSha(left))
      : t('compare.openVersionOf', names.base);
  return (
    <span className="open-btns" role="group" aria-label={t('compare.openMenu')}>
      <Button small icon="diff" title={t('compare.openDiff')} onClick={() => openDiffTab(path)}>
        {t('compare.openDiff.short')}
      </Button>
      <Button small className="ghost" icon="go-to-file" title={baseTitle} disabled={!left || !file || file.status === 'A'} onClick={() => openBaseVersion(path)}>
        <span className="open-btn-name">{names.base ?? t('compare.openBase.short')}</span>
      </Button>
      <Button small className="ghost" icon="go-to-file" title={t('compare.openVersionOf', names.target)} disabled={file?.status === 'D'} onClick={() => openTargetVersion(path)}>
        <span className="open-btn-name">{names.target || t('compare.openTarget.short')}</span>
      </Button>
    </span>
  );
}
