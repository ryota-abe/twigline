import { create } from 'zustand';
import type { BranchComparison, ChangedFile, CompareMode, DiffHunk, DiffTarget, FileContent, FileDiff, RefInfo, TreeNames } from '../../../shared/protocol';
import { t } from '../i18n';
import { isCancelled } from '../rpc/RpcClient';
import { expandGap } from '../util/diffExpand';
import { shortSha } from '../util/format';
import { confirm, fetchRemote, getRpc, reportError, saveUi, setView, uiAction } from './actions';
import { get as getMain } from './store';

// The Compare tab: the commits and files a branch has that another branch (the base) does not, read from the local clone
// without checking anything out. With no base it only shows the files of the branch.

export interface CompareSel {
  /** Branch (or tag or SHA) whose changes are looked at */
  target: string;
  /** What it is compared with. null: only the files of the target are looked at */
  base: string | null;
  mode: CompareMode;
}

export type CompareListMode = 'changed' | 'all';

export interface CompareState {
  /** The comparison on screen. null before anything has been compared */
  sel: CompareSel | null;
  /** The screen for choosing the branch to look at is open */
  picking: boolean;
  result: BranchComparison | null;
  loading: boolean;
  /** Narrowed to one commit of the list (its own changes only) */
  commit: string | null;
  /** Files changed by that commit, and its first parent */
  commitFiles: ChangedFile[] | null;
  commitParent: string | null;
  listMode: CompareListMode;
  /** Every file of the target (for "All files" and the search) */
  tree: TreeNames | null;
  treeLoading: boolean;
  query: string;
  selected: string[];
  anchor: string | null;
  /** The file shown on the right */
  current: string | null;
  diff: FileDiff | null;
  content: FileContent | null;
  paneLoading: boolean;
  wholeFile: boolean;
}

const INITIAL: CompareState = {
  sel: null,
  picking: false,
  result: null,
  loading: false,
  commit: null,
  commitFiles: null,
  commitParent: null,
  listMode: 'changed',
  tree: null,
  treeLoading: false,
  query: '',
  selected: [],
  anchor: null,
  current: null,
  diff: null,
  content: null,
  paneLoading: false,
  wholeFile: false,
};

export const useCompare = create<CompareState>(() => ({ ...INITIAL }));
const get = useCompare.getState;
const set = useCompare.setState;
const repo = () => getMain().boot.repo;

// ---------------------------------------------------------------------------
// Which branch to compare with when none is chosen
// ---------------------------------------------------------------------------

function findRef(name: string): RefInfo | undefined {
  const refs = getMain().snapshot?.refs ?? [];
  return refs.find((r) => r.kind === 'head' && r.name === name) ?? refs.find((r) => r.kind === 'remote' && r.name === name) ?? refs.find((r) => r.kind === 'tag' && r.name === name);
}

function hasBranch(name: string): boolean {
  return (getMain().snapshot?.refs ?? []).some((r) => (r.kind === 'head' || r.kind === 'remote') && r.name === name);
}

/** The remote a branch belongs to (a local branch: the remote of its upstream), or the first remote */
function remoteOf(ref: RefInfo | undefined): string | undefined {
  const remotes = getMain().snapshot?.remotes ?? [];
  if (ref?.kind === 'remote' && ref.remote) return ref.remote;
  const up = ref?.upstream;
  if (up) {
    const r = remotes.find((x) => up.startsWith(`${x.name}/`));
    if (r) return r.name;
  }
  return remotes.find((x) => x.name === 'origin')?.name ?? remotes[0]?.name;
}

/** The default branch of the repository: the remote's HEAD (origin/main), else a local main or master */
export function defaultBranch(): { name: string; local: string } | null {
  const s = getMain().snapshot;
  if (!s) return null;
  const remotes = [...s.remotes].sort((a, b) => (a.name === 'origin' ? -1 : b.name === 'origin' ? 1 : 0));
  for (const r of remotes) {
    if (r.head && hasBranch(`${r.name}/${r.head}`)) return { name: `${r.name}/${r.head}`, local: r.head };
  }
  for (const name of ['main', 'master']) if (hasBranch(name)) return { name, local: name };
  return null;
}

/**
 * What a branch is compared with when none is chosen: the target branch of its pull request (for a stack of PRs, the branch
 * below it), else the default branch. null when the branch is the default branch itself (then only its files are shown)
 */
export function defaultBase(target: string): string | null {
  const ref = findRef(target);
  const pr = ref && ref.kind !== 'tag' ? getMain().pullRequests?.byRef[ref.fullName] : undefined;
  if (pr) {
    const remote = remoteOf(ref);
    const candidates = [remote ? `${remote}/${pr.baseRef}` : undefined, pr.baseRef].filter((x): x is string => !!x);
    const found = candidates.find((c) => c !== target && hasBranch(c));
    if (found) return found;
  }
  const def = defaultBranch();
  if (!def) return null;
  if (target === def.name || target === def.local) return null;
  // A remote branch is compared with the remote default branch, a local one too (it holds what others have merged)
  return def.name;
}

/**
 * The refs to compare with, those that split off nearest the tip of the target first. counts: ahead / behind of each ref
 * against the target, by full ref name (behind: commits of the target since they split; ahead: commits only the ref has).
 * Fewest behind first, then fewest ahead; a tie keeps the order the refs came in (branches, remote branches, tags).
 * Refs that could not be counted go after the others; without counts (still loading, or failed) the order is kept
 */
export function nearestFirst(refs: readonly RefInfo[], counts: Record<string, { ahead: number; behind: number }> | null | undefined): RefInfo[] {
  if (!counts) return [...refs];
  const key = (r: RefInfo): [number, number] => {
    const c = counts[r.fullName];
    return c ? [c.behind, c.ahead] : [Infinity, Infinity];
  };
  // Array.prototype.sort is stable, so ties keep their order
  return refs
    .map((r) => ({ r, k: key(r) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || 0)
    .map((x) => x.r);
}

// ---------------------------------------------------------------------------
// Opening a comparison
// ---------------------------------------------------------------------------

/** Show the Compare tab: the previous comparison if there is one, else the screen for choosing a branch */
export function showCompareTab(): void {
  setView('compare');
  const s = get();
  if (s.sel) return;
  const last = getMain().ui.compareLast;
  if (last && findRef(last.target)) void openCompare(last.target, last.base, last.mode);
  else set({ picking: true });
}

/**
 * Compare target with base (undefined: the default for target; null: only look at the files of target).
 * Opens the Compare tab
 */
export async function openCompare(target: string, base?: string | null, mode?: CompareMode): Promise<void> {
  const sel: CompareSel = {
    target,
    base: base === undefined ? defaultBase(target) : base,
    mode: mode ?? get().sel?.mode ?? getMain().ui.compareLast?.mode ?? 'mergeBase',
  };
  setView('compare');
  const keepPath = get().sel?.target === target ? get().current : null;
  set({ ...INITIAL, sel, listMode: sel.base ? 'changed' : 'all', query: get().query, wholeFile: get().wholeFile, current: keepPath });
  saveUi({ compareLast: sel });
  await loadComparison();
}

/** Look at the files of a branch (no base) */
export function browseFiles(target: string): Promise<void> {
  return openCompare(target, null);
}

export function showPicker(): void {
  setView('compare');
  set({ picking: true });
}

export function closePicker(): void {
  if (get().sel) set({ picking: false });
}

export function setBase(base: string | null): void {
  const sel = get().sel;
  if (sel) void openCompare(sel.target, base, sel.mode);
}

export function setMode(mode: CompareMode): void {
  const sel = get().sel;
  if (sel && sel.mode !== mode) void openCompare(sel.target, sel.base, mode);
}

let loadCtrl: AbortController | undefined;

export async function loadComparison(): Promise<void> {
  const sel = get().sel;
  if (!sel) return;
  loadCtrl?.abort();
  const ctrl = (loadCtrl = new AbortController());
  set({ loading: true });
  try {
    const result = await getRpc().request('compare/branches', { repo: repo(), target: sel.target, base: sel.base ?? undefined, mode: sel.mode }, ctrl.signal);
    if (ctrl.signal.aborted) return;
    if (!result) {
      set({ loading: false, result: null });
      return;
    }
    const prevTree = get().tree;
    set({ result, loading: false, tree: prevTree?.sha === result.target.sha ? prevTree : null });
    // A commit that is no longer in the list stops narrowing
    const c = get().commit;
    if (c && !result.commits.some((r) => r.sha === c)) set({ commit: null, commitFiles: null, commitParent: null });
    if (get().listMode === 'all' || !result.base) void loadTree();
    pickFile();
  } catch (e) {
    if (isCancelled(e)) return;
    set({ loading: false });
    reportError(e);
  }
}

/** Refs moved (fetch, commit, ...): compare again if the tab is in use */
export function onRefsChanged(): void {
  if (get().sel && getMain().view === 'compare') void loadComparison();
}

async function loadTree(): Promise<void> {
  const r = get().result;
  if (!r || get().tree?.sha === r.target.sha || get().treeLoading) return;
  set({ treeLoading: true });
  try {
    const tree = await getRpc().request('tree/names', { repo: repo(), sha: r.target.sha });
    if (get().result?.target.sha === tree.sha) set({ tree });
  } catch (e) {
    reportError(e);
  } finally {
    set({ treeLoading: false });
  }
}

export function setListMode(listMode: CompareListMode): void {
  set({ listMode });
  if (listMode === 'all') void loadTree();
}

export function setQuery(query: string): void {
  set({ query });
}

// ---------------------------------------------------------------------------
// The files on the left
// ---------------------------------------------------------------------------

/** Changed files of what is shown (one commit when narrowed). Empty when there is no base */
export function changedFiles(s: CompareState): ChangedFile[] {
  if (s.commit) return s.commitFiles ?? [];
  return s.result?.base ? s.result.files : [];
}

/** The revision the right side of the list shows (the commit when narrowed, else the tip of the target) */
export function shownSha(s: CompareState): string | undefined {
  return s.commit ?? s.result?.target.sha;
}

/** What the two sides of the shown diff are called: the branch names, or the commit and its parent when one commit is shown */
export function sideNames(s: Pick<CompareState, 'commit' | 'commitParent' | 'result' | 'sel'>): {
  target: string;
  base: string | null;
  /** The left side is where the branch split off from the base, not the base's tip */
  splitPoint: boolean;
} {
  if (s.commit) return { target: shortSha(s.commit), base: s.commitParent ? shortSha(s.commitParent) : null, splitPoint: false };
  const r = s.result;
  return { target: r?.target.ref ?? s.sel?.target ?? '', base: r?.base?.ref ?? null, splitPoint: !!r?.base && s.sel?.mode === 'mergeBase' };
}

/** The revision the left side of the diff comes from */
export function leftSha(s: CompareState): string | undefined {
  if (s.commit) return s.commitParent ?? undefined;
  return s.result?.from ?? undefined;
}

function diffTarget(s: CompareState): DiffTarget | null {
  if (s.commit) return { kind: 'commit', sha: s.commit };
  const r = s.result;
  if (!r?.base || !r.from) return null;
  return { kind: 'range', from: r.from, to: r.target.sha };
}

function pickFile(): void {
  const s = get();
  const files = changedFiles(s);
  const cur = s.current;
  const all = s.tree?.paths;
  if (cur && (files.some((f) => f.path === cur) || (s.listMode === 'all' && all?.includes(cur)))) {
    void loadPane();
    return;
  }
  const first = files[0]?.path ?? null;
  set({ current: first, selected: first ? [first] : [], anchor: first, diff: null, content: null });
  if (first) void loadPane();
}

/** Select a file (ordered: the paths in display order, for Shift) */
export function selectPath(path: string, mods: { ctrl?: boolean; shift?: boolean }, ordered: readonly string[]): void {
  const s = get();
  if (mods.shift && s.anchor) {
    const a = ordered.indexOf(s.anchor);
    const b = ordered.indexOf(path);
    if (a >= 0 && b >= 0) {
      set({ selected: ordered.slice(Math.min(a, b), Math.max(a, b) + 1) });
      return;
    }
  }
  if (mods.ctrl) {
    const selected = s.selected.includes(path) ? s.selected.filter((p) => p !== path) : [...s.selected, path];
    set({ selected, anchor: path });
    return;
  }
  set({ selected: [path], anchor: path });
  if (s.current !== path) {
    set({ current: path, wholeFile: get().wholeFile });
    void loadPane();
  }
}

export async function selectCommit(sha: string | null): Promise<void> {
  if (get().commit === sha) sha = null;
  set({ commit: sha, commitFiles: null, commitParent: null });
  if (!sha) {
    pickFile();
    return;
  }
  try {
    const d = await getRpc().request('commit/detail', { repo: repo(), sha });
    if (get().commit !== sha) return;
    set({ commitFiles: d.files, commitParent: d.parents[0] ?? null });
    pickFile();
  } catch (e) {
    reportError(e);
  }
}

// ---------------------------------------------------------------------------
// The right side: a diff, or the content of a file
// ---------------------------------------------------------------------------

let paneCtrl: AbortController | undefined;
/** The new side of the file, for showing the lines a diff leaves out */
let newSide: { sha: string; path: string; lines: string[] } | null = null;

export async function loadPane(): Promise<void> {
  paneCtrl?.abort();
  const ctrl = (paneCtrl = new AbortController());
  const s = get();
  const path = s.current;
  const sha = shownSha(s);
  if (!path || !sha) {
    set({ diff: null, content: null, paneLoading: false });
    return;
  }
  const file = changedFiles(s).find((f) => f.path === path);
  const target = diffTarget(s);
  set({ paneLoading: true });
  try {
    if (file && target) {
      const { context, ignoreWhitespace } = getMain().diffOpts;
      const diff = await getRpc().request(
        'diff/file',
        { repo: repo(), target, path, oldPath: file.oldPath, context, ignoreWhitespace, wholeFile: s.wholeFile || undefined },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      set({ diff, content: null, paneLoading: false });
    } else {
      const content = await getRpc().request('file/content', { repo: repo(), sha, path }, ctrl.signal);
      if (ctrl.signal.aborted) return;
      set({ content, diff: null, paneLoading: false });
    }
  } catch (e) {
    if (isCancelled(e)) return;
    set({ paneLoading: false });
    reportError(e);
  }
}

export function setWholeFile(wholeFile: boolean): void {
  set({ wholeFile });
  void loadPane();
}

/** Show the unchanged lines before hunk index (index === number of hunks: after the last one) */
export async function expandHunkGap(index: number): Promise<void> {
  const s = get();
  const diff = s.diff;
  const sha = shownSha(s);
  if (!diff || !sha || !s.current) return;
  try {
    if (newSide?.sha !== sha || newSide.path !== s.current) {
      const c = await getRpc().request('file/content', { repo: repo(), sha, path: s.current });
      if (!c.lines) return;
      newSide = { sha, path: c.path, lines: c.lines };
    }
    if (get().diff !== diff) return;
    set({ diff: expandGap(diff, index, newSide.lines) });
  } catch (e) {
    reportError(e);
  }
}

/** Number of lines of the new side when known (for the gap after the last hunk) */
export function knownLineCount(sha: string | undefined, path: string | null): number | undefined {
  return newSide && newSide.sha === sha && newSide.path === path ? newSide.lines.length : undefined;
}

/** File content shown as a diff with only unchanged lines, so that the diff drawing and syntax colors are reused */
export function contentAsDiff(c: FileContent): FileDiff {
  const lines = c.lines ?? [];
  const hunk: DiffHunk = {
    index: 0,
    oldStart: 1,
    oldLines: lines.length,
    newStart: 1,
    newLines: lines.length,
    header: '',
    lines: lines.map((text, i) => ({ id: i, kind: ' ', oldNo: i + 1, newNo: i + 1, text })),
  };
  return {
    diffId: '',
    fingerprint: '',
    path: c.path,
    target: { kind: 'commit', sha: c.sha },
    binary: c.binary,
    truncated: false,
    totalLines: lines.length,
    encoding: c.encoding,
    fileMode: 'modified',
    lineOps: false,
    hunks: lines.length > 0 ? [hunk] : [],
  };
}

// ---------------------------------------------------------------------------
// Opening files in editor tabs
// ---------------------------------------------------------------------------

function fileOf(path: string): ChangedFile | undefined {
  return changedFiles(get()).find((f) => f.path === path);
}

/** The diff of a changed file in an editor tab (the target's version of an unchanged file) */
export function openDiffTab(path: string): void {
  const s = get();
  const f = fileOf(path);
  const target = diffTarget(s);
  if (f && target) uiAction({ kind: 'openDiff', target, path, oldPath: f.oldPath });
  else openTargetVersion(path);
}

export function openTargetVersion(path: string): void {
  const sha = shownSha(get());
  if (!sha || fileOf(path)?.status === 'D') return;
  uiAction({ kind: 'openFile', path, sha });
}

export function openBaseVersion(path: string): void {
  const s = get();
  const sha = leftSha(s);
  const f = fileOf(path);
  if (!sha || !f || f.status === 'A') return;
  uiAction({ kind: 'openFile', path: f.oldPath ?? path, sha });
}

/** Double-click on a file of the list */
export function openPath(path: string): void {
  if (fileOf(path)) openDiffTab(path);
  else openTargetVersion(path);
}

/** Many tabs at once: asks first above this number */
const MANY_TABS = 10;

async function manyOk(n: number): Promise<boolean> {
  if (n <= MANY_TABS) return n > 0;
  return confirm({ title: t('compare.openMany.title'), message: t('compare.openMany.message', String(n)), okLabel: t('compare.openMany.ok') });
}

export async function openAll(which: 'diff' | 'target' | 'base'): Promise<void> {
  const files = changedFiles(get()).filter((f) => (which === 'target' ? f.status !== 'D' : which === 'base' ? f.status !== 'A' : true));
  if (!(await manyOk(files.length))) return;
  for (const f of files) {
    if (which === 'diff') openDiffTab(f.path);
    else if (which === 'target') openTargetVersion(f.path);
    else openBaseVersion(f.path);
  }
}

/** The paths a right-click acts on: everything selected if the file is among them */
export function contextPaths(path: string): string[] {
  const s = get();
  return s.selected.includes(path) ? s.selected : [path];
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

export function fetchForCompare(): void {
  void fetchRemote('*');
}
