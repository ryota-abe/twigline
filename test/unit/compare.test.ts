import { beforeEach, describe, expect, it } from 'vitest';
import type { BranchComparison, DiffHunk, DiffLine, FileDiff, PullRequestInfo, RefInfo, RepoSnapshot } from '../../shared/protocol';
import { MockHost } from '../../webview/src/rpc/MockHost';
import { RpcClient } from '../../webview/src/rpc/RpcClient';
import * as actions from '../../webview/src/store/actions';
import * as compare from '../../webview/src/store/compare';
import { DEFAULT_UI, useStore } from '../../webview/src/store/store';
import { expandGap, gapBefore } from '../../webview/src/util/diffExpand';
import { fuzzyFilter, fuzzyMatch, queryTerms } from '../../webview/src/util/fuzzy';
import { splitRows } from '../../webview/src/util/splitDiff';
import { buildTree } from '../../webview/src/util/tree';

// The Compare tab: file search, side-by-side rows, showing lines a diff leaves out, the default base and the store

describe('fuzzy file search', () => {
  const paths = ['src/components/LoginForm.tsx', 'src/hooks/useAuth.ts', 'src/auth/login.ts', 'docs/logging.md', 'README.md'];
  const names = (q: string) => fuzzyFilter(paths, q, (p) => p).map((x) => x.item);

  it('matches characters in order, ignoring case', () => {
    expect(names('lgfm')).toEqual(['src/components/LoginForm.tsx']);
    expect(names('README')).toEqual(['README.md']);
    expect(names('xyz')).toEqual([]);
  });

  it('needs every word separated by spaces to match', () => {
    expect(names('hooks auth')).toEqual(['src/hooks/useAuth.ts']);
    expect(names('  ')).toEqual(paths);
  });

  it('ranks matches at the start of names and runs of characters first', () => {
    expect(names('login')[0]).toBe('src/auth/login.ts');
    // Characters that start the file name beat ones scattered through folders
    expect(names('lf')[0]).toBe('src/components/LoginForm.tsx');
  });

  it('returns where the characters matched, for highlighting', () => {
    const m = fuzzyMatch(queryTerms('rdme'), 'README.md');
    expect(m?.positions).toEqual([0, 3, 4, 5]);
    expect(fuzzyMatch(queryTerms('zz'), 'README.md')).toBeNull();
  });

  it('handles very long paths and many files quickly', () => {
    const long = 'a/'.repeat(800) + 'target.txt';
    expect(fuzzyMatch(queryTerms('target'), long)?.positions).toHaveLength(6);
    const many = Array.from({ length: 50_000 }, (_, i) => `src/module${i % 300}/sub${i % 7}/file${i}.ts`);
    const start = performance.now();
    const hits = fuzzyFilter(many, 'mod12 file99', (p) => p);
    expect(hits.length).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe('file tree', () => {
  it('groups files into folders, folders first, and merges single-child folders', () => {
    const tree = buildTree(['b.txt', 'src/x/a.ts', 'src/x/b.ts', 'a/only/deep.txt'], (p) => p);
    expect(tree.map((n) => n.name)).toEqual(['a/only', 'src/x', 'b.txt']);
    expect(tree[1].children.map((n) => n.item)).toEqual(['src/x/a.ts', 'src/x/b.ts']);
  });
});

let nextId = 0;
const line = (kind: DiffLine['kind'], text: string, oldNo?: number, newNo?: number): DiffLine => ({ id: nextId++, kind, text, oldNo, newNo });
function hunk(index: number, oldStart: number, newStart: number, lines: DiffLine[]): DiffHunk {
  const oldLines = lines.filter((l) => l.kind !== '+').length;
  const newLines = lines.filter((l) => l.kind !== '-').length;
  return { index, oldStart, oldLines, newStart, newLines, header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@ fn`, lines };
}
function fileDiff(hunks: DiffHunk[]): FileDiff {
  return { diffId: 'd', fingerprint: '', path: 'f.txt', target: { kind: 'range', from: 'a', to: 'b' }, binary: false, truncated: false, totalLines: 0, encoding: 'UTF-8', fileMode: 'modified', lineOps: false, hunks };
}

describe('side-by-side rows', () => {
  it('pairs each run of deleted lines with the added lines after it', () => {
    nextId = 0;
    const h = hunk(0, 1, 1, [line(' ', 'a', 1, 1), line('-', 'b', 2), line('-', 'c', 3), line('+', 'B', undefined, 2), line(' ', 'd', 4, 3), line('+', 'e', undefined, 4)]);
    const rows = splitRows([h]);
    const show = rows.map((r) => (r.kind === 'hunk' ? 'hunk' : `${r.left?.text ?? '_'}|${r.right?.text ?? '_'}`));
    expect(show).toEqual(['hunk', 'a|a', 'b|B', 'c|_', 'd|d', '_|e']);
  });
});

describe('showing the lines a diff leaves out', () => {
  // The new side of the file: 20 lines. Line 5 was changed and line 15 added
  const file = Array.from({ length: 20 }, (_, i) => `n${i + 1}`);
  function sample(): FileDiff {
    nextId = 0;
    return fileDiff([
      hunk(0, 4, 4, [line(' ', 'n4', 4, 4), line('-', 'o5', 5), line('+', 'n5', undefined, 5), line(' ', 'n6', 6, 6)]),
      hunk(1, 13, 13, [line(' ', 'n13', 13, 13), line(' ', 'n14', 14, 14), line('+', 'n15', undefined, 15), line(' ', 'n16', 15, 16)]),
    ]);
  }

  it('knows the hidden lines before, between and after the hunks', () => {
    const d = sample();
    expect(gapBefore(d, 0)).toEqual({ from: 1, to: 3, oldOffset: 0 });
    expect(gapBefore(d, 1)).toEqual({ from: 7, to: 12, oldOffset: 0 });
    // After the last hunk only once the line count is known; old numbers are one behind after the added line
    expect(gapBefore(d, 2)).toBeNull();
    expect(gapBefore(d, 2, 20)).toEqual({ from: 17, to: 20, oldOffset: -1 });
  });

  it('fills a gap and joins the hunks it separated', () => {
    const d = expandGap(sample(), 1, file);
    expect(d.hunks).toHaveLength(1);
    const h = d.hunks[0];
    expect(h.lines.map((l) => l.text)).toEqual(['n4', 'o5', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10', 'n11', 'n12', 'n13', 'n14', 'n15', 'n16']);
    expect(h.lines.find((l) => l.text === 'n7')).toMatchObject({ oldNo: 7, newNo: 7 });
    expect([h.oldStart, h.oldLines, h.newStart, h.newLines]).toEqual([4, 12, 4, 13]);
    expect(h.header).toBe('@@ -4,12 +4,13 @@ fn');
    // Filled lines have ids of their own (syntax colors are keyed by id)
    expect(new Set(h.lines.map((l) => l.id)).size).toBe(h.lines.length);
  });

  it('fills the start and the end of the file', () => {
    let d = expandGap(sample(), 0, file);
    expect(d.hunks[0]).toMatchObject({ oldStart: 1, newStart: 1 });
    expect(d.hunks[0].lines.slice(0, 3).map((l) => [l.oldNo, l.newNo])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
    d = expandGap(d, d.hunks.length, file);
    const last = d.hunks[d.hunks.length - 1];
    expect(last.lines.slice(-1)[0]).toMatchObject({ text: 'n20', oldNo: 19, newNo: 20 });
    expect(gapBefore(d, d.hunks.length, file.length)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Default base and the store
// ---------------------------------------------------------------------------

const sha = (n: number) => n.toString(16).padStart(40, '0');
const ref = (kind: RefInfo['kind'], name: string, n: number, extra: Partial<RefInfo> = {}): RefInfo => ({
  kind,
  name,
  fullName: kind === 'head' ? `refs/heads/${name}` : kind === 'remote' ? `refs/remotes/${name}` : `refs/tags/${name}`,
  sha: sha(n),
  ...(kind === 'remote' ? { remote: name.split('/')[0] } : {}),
  ...extra,
});
const pr = (baseRef: string): PullRequestInfo => ({ number: 1, title: 't', url: 'https://example.com/1', state: 'open', headRef: 'x', baseRef, updatedAt: 0 });

function setRepo(refs: RefInfo[], prs: Record<string, PullRequestInfo> = {}, remoteHead = 'main') {
  const snapshot = {
    repo: 'r',
    root: '/r',
    name: 'r',
    head: { sha: sha(1), branch: 'main', detached: false, unborn: false, ahead: 0, behind: 0 },
    refs,
    remotes: [{ name: 'origin', head: remoteHead }],
    stashes: [],
    sequence: null,
    submodules: [],
    user: {},
    features: { stashStaged: true, updateRefs: true, pullAutostash: true },
    gitVersion: '2.45.0',
    objectFormat: 'sha1',
  } as RepoSnapshot;
  useStore.setState({ snapshot, pullRequests: { status: 'ok', byRef: prs }, boot: { repo: 'r', root: '/r' }, ui: { ...DEFAULT_UI }, view: 'history' });
}

describe('default base', () => {
  it('uses the target branch of the PR, the remote one when it exists', () => {
    setRepo([ref('head', 'main', 1), ref('remote', 'origin/main', 1), ref('head', 'feat', 2, { upstream: 'origin/feat' }), ref('remote', 'origin/develop', 3)], {
      'refs/heads/feat': pr('develop'),
    });
    expect(compare.defaultBase('feat')).toBe('origin/develop');
  });

  it('uses the branch below in a stack of PRs, else the default branch', () => {
    setRepo([ref('head', 'main', 1), ref('remote', 'origin/main', 1), ref('head', 'part1', 2), ref('head', 'part2', 3), ref('head', 'solo', 4)], {
      'refs/heads/part2': pr('part1'),
    });
    expect(compare.defaultBase('part2')).toBe('part1');
    expect(compare.defaultBase('solo')).toBe('origin/main');
  });

  it('compares nothing for the default branch itself', () => {
    setRepo([ref('head', 'main', 1), ref('remote', 'origin/main', 1), ref('head', 'x', 2)]);
    expect(compare.defaultBase('main')).toBeNull();
    expect(compare.defaultBase('origin/main')).toBeNull();
    expect(compare.defaultBranch()).toEqual({ name: 'origin/main', local: 'main' });
  });

  it('falls back to a local main when the remote has no default branch', () => {
    setRepo([ref('head', 'main', 1), ref('head', 'x', 2)], {}, '');
    expect(compare.defaultBase('x')).toBe('main');
  });
});

describe('Compare tab store', () => {
  const comparison: BranchComparison = {
    target: { ref: 'feat', sha: sha(2) },
    base: { ref: 'origin/main', sha: sha(1) },
    mode: 'mergeBase',
    mergeBase: sha(9),
    from: sha(9),
    commits: [{ sha: sha(2), parents: [sha(9)], author: 'A', email: 'a@x', authorTime: 0, subject: 'feat' }],
    ahead: 1,
    behind: 0,
    files: [
      { path: 'a.txt', status: 'M', additions: 1, deletions: 1 },
      { path: 'new.txt', status: 'A', additions: 2 },
    ],
  };
  let host: MockHost;

  beforeEach(() => {
    setRepo([ref('head', 'main', 1), ref('remote', 'origin/main', 1), ref('head', 'feat', 2)]);
    useStore.setState({ diffOpts: { context: 3, ignoreWhitespace: false } });
    compare.useCompare.setState({ sel: null, picking: false, result: null, current: null, selected: [], diff: null, content: null, tree: null, commit: null, commitFiles: null });
    host = new MockHost({
      'compare/branches': (p) => (p.base ? comparison : { ...comparison, base: null, from: null, mergeBase: null, files: [], commits: [], ahead: 0 }),
      'diff/file': (p) => ({ ...fileDiff([]), path: p.path, target: p.target }),
      'file/content': (p) => ({ sha: p.sha, path: p.path, binary: false, size: 3, encoding: 'UTF-8', lines: ['x'] }),
      'tree/names': (p) => ({ sha: p.sha, paths: ['a.txt', 'docs/readme.md', 'new.txt'], truncated: false }),
      'commit/detail': (p) => ({ sha: p.sha, parents: [sha(9)], files: [{ path: 'new.txt', status: 'A' }] }) as never,
      'ui/action': () => undefined,
    });
    actions.setRpc(new RpcClient(host));
  });

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };

  it('opens the tab on the choosing screen when nothing was compared', () => {
    compare.showCompareTab();
    expect(useStore.getState().view).toBe('compare');
    expect(compare.useCompare.getState().picking).toBe(true);
  });

  it('compares with the default base and shows the first changed file as a diff from the fork point', async () => {
    await compare.openCompare('feat');
    const call = host.calls.find((c) => c.method === 'compare/branches');
    expect(call?.params).toMatchObject({ target: 'feat', base: 'origin/main', mode: 'mergeBase' });
    expect(useStore.getState().ui.compareLast).toEqual({ target: 'feat', base: 'origin/main', mode: 'mergeBase' });
    await until(() => !!compare.useCompare.getState().diff);
    expect(compare.useCompare.getState().current).toBe('a.txt');
    expect(host.calls.find((c) => c.method === 'diff/file')?.params).toMatchObject({ path: 'a.txt', target: { kind: 'range', from: sha(9), to: sha(2) } });
  });

  it('shows an unchanged file of "All files" as its content, and narrows to one commit', async () => {
    await compare.openCompare('feat');
    compare.setListMode('all');
    await until(() => !!compare.useCompare.getState().tree);
    compare.selectPath('docs/readme.md', {}, ['a.txt', 'docs/readme.md', 'new.txt']);
    await until(() => !!compare.useCompare.getState().content);
    expect(host.calls.find((c) => c.method === 'file/content')?.params).toMatchObject({ sha: sha(2), path: 'docs/readme.md' });

    compare.setListMode('changed');
    await compare.selectCommit(sha(2));
    await until(() => compare.useCompare.getState().diff?.target.kind === 'commit');
    expect(compare.useCompare.getState().current).toBe('new.txt');
    expect(compare.leftSha(compare.useCompare.getState())).toBe(sha(9));
  });

  it('only lists the files of a branch with no base, and selects a range with Shift', async () => {
    await compare.browseFiles('main');
    const s = compare.useCompare.getState();
    expect(s.sel).toEqual({ target: 'main', base: null, mode: 'mergeBase' });
    expect(s.listMode).toBe('all');
    await until(() => !!compare.useCompare.getState().tree);
    const order = ['a.txt', 'docs/readme.md', 'new.txt'];
    compare.selectPath('a.txt', {}, order);
    compare.selectPath('new.txt', { shift: true }, order);
    expect(compare.useCompare.getState().selected).toEqual(order);
    expect(compare.contextPaths('docs/readme.md')).toEqual(order);
    expect(compare.contextPaths('other.txt')).toEqual(['other.txt']);
  });
});

describe('names of the two sides', () => {
  const result = {
    target: { ref: 'feature/login', sha: 'b'.repeat(40) },
    base: { ref: 'origin/main', sha: 'c'.repeat(40) },
    from: 'a'.repeat(40),
  } as unknown as BranchComparison;
  const sel = (mode: 'mergeBase' | 'tips') => ({ target: 'feature/login', base: 'origin/main', mode });

  it('uses the branch names, and says when the left side is where the branch split off', () => {
    expect(compare.sideNames({ commit: null, commitParent: null, result, sel: sel('mergeBase') })).toEqual({ target: 'feature/login', base: 'origin/main', splitPoint: true });
    expect(compare.sideNames({ commit: null, commitParent: null, result, sel: sel('tips') })).toEqual({ target: 'feature/login', base: 'origin/main', splitPoint: false });
  });

  it('uses the commit and its parent when one commit is shown', () => {
    expect(compare.sideNames({ commit: '1234567890', commitParent: 'abcdef0123', result, sel: sel('mergeBase') })).toEqual({ target: '1234567', base: 'abcdef0', splitPoint: false });
  });

  it('has no base name when there is nothing to compare with', () => {
    const none = { ...result, target: { ref: 'main', sha: 'd'.repeat(40) }, base: null, from: null } as unknown as BranchComparison;
    expect(compare.sideNames({ commit: null, commitParent: null, result: none, sel: { target: 'main', base: null, mode: 'mergeBase' } })).toEqual({ target: 'main', base: null, splitPoint: false });
  });
});

describe('order of the branches to compare with', () => {
  const refs = [ref('head', 'main', 1), ref('head', 'part1', 2), ref('head', 'old', 3), ref('remote', 'origin/main', 1), ref('remote', 'origin/feat', 4), ref('tag', 'v1', 5)];
  const names = (counts: Parameters<typeof compare.nearestFirst>[1]) => compare.nearestFirst(refs, counts).map((r) => r.name);

  it('puts the ones that split off nearest the tip of the branch first, then those with fewer commits of their own', () => {
    const counts = {
      'refs/heads/main': { ahead: 0, behind: 3 },
      'refs/heads/part1': { ahead: 0, behind: 1 },
      'refs/heads/old': { ahead: 4, behind: 6 },
      'refs/remotes/origin/main': { ahead: 2, behind: 3 },
      'refs/remotes/origin/feat': { ahead: 0, behind: 0 },
      'refs/tags/v1': { ahead: 0, behind: 6 },
    };
    expect(names(counts)).toEqual(['origin/feat', 'part1', 'main', 'origin/main', 'v1', 'old']);
  });

  it('keeps branches before remote branches before tags when they are as near', () => {
    const same = { ahead: 1, behind: 2 };
    const counts = Object.fromEntries(refs.map((r) => [r.fullName, same]));
    expect(names(counts)).toEqual(refs.map((r) => r.name));
  });

  it('puts refs that could not be counted last, and keeps the order while there are no counts', () => {
    expect(names({ 'refs/tags/v1': { ahead: 0, behind: 1 } })).toEqual(['v1', 'main', 'part1', 'old', 'origin/main', 'origin/feat']);
    expect(names(undefined)).toEqual(refs.map((r) => r.name));
    expect(names(null)).toEqual(refs.map((r) => r.name));
  });
});
