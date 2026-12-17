import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HeadInfo, RepoSnapshot } from '../../shared/protocol';
import { Header } from '../../webview/src/components/Header';
import { getLang, setLang, t } from '../../webview/src/i18n';
import { useStore } from '../../webview/src/store/store';

// The row of tabs at the top of the panel: how it is grouped for wrapping, the ▾ on the branch name,
// the sync buttons (kept apart from count badges) and the menu labels

// Server rendering reads the store's initial state (useSyncExternalStore's server snapshot),
// so the hook is replaced with one that reads the current state
vi.mock('../../webview/src/store/store', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../webview/src/store/store')>();
  const real = m.useStore;
  const read = <T,>(selector: (s: ReturnType<typeof real.getState>) => T) => selector(real.getState());
  return { ...m, useStore: Object.assign(read, real) };
});

const sha = 'a'.repeat(40);
const initial = useStore.getState();

function snapshot(head: Partial<HeadInfo> = {}): RepoSnapshot {
  return {
    repo: 'r',
    root: '/r',
    name: 'r',
    head: { sha, branch: 'main', detached: false, unborn: false, upstream: 'origin/main', ahead: 0, behind: 0, ...head },
    refs: [],
    remotes: [],
    stashes: [],
    sequence: null,
    submodules: [],
    user: {},
    features: { stashStaged: true, updateRefs: true, pullAutostash: true },
    gitVersion: '2.48.0',
    objectFormat: 'sha1',
  } as RepoSnapshot;
}

function render(view: 'history' | 'fileStatus', head: Partial<HeadInfo> = {}): string {
  useStore.setState({ view, snapshot: snapshot(head) });
  return renderToStaticMarkup(createElement(Header));
}

/** Count of class="..." attributes that contain the class */
function count(html: string, cls: string): number {
  return [...html.matchAll(/class="([^"]*)"/g)].filter((m) => m[1].split(' ').includes(cls)).length;
}

/** Position of the first element with the class (-1 if none) */
function at(html: string, cls: string): number {
  const m = [...html.matchAll(/class="([^"]*)"/g)].find((x) => x[1].split(' ').includes(cls));
  return m?.index ?? -1;
}

const lang = getLang();
afterEach(() => {
  useStore.setState(initial, true);
  setLang(lang);
});

describe('Header', () => {
  it('groups search and filter, and the branch with the menu, so each wraps as a whole', () => {
    const html = render('history');
    expect(count(html, 'spacer')).toBe(0);
    const filter = at(html, 'header-filter');
    const right = at(html, 'header-right');
    expect(filter).toBeGreaterThan(at(html, 'tabs'));
    // The search box and the filter button are inside the filter group, before the right group starts
    expect(at(html, 'search-box')).toBeGreaterThan(filter);
    expect(at(html, 'search-box')).toBeLessThan(right);
    // The branch and the "..." menu are inside the right group, so "..." cannot drop to the next line alone
    expect(at(html, 'head-status')).toBeGreaterThan(right);
    expect(html.lastIndexOf('codicon-ellipsis')).toBeGreaterThan(right);
  });

  it('keeps the right group when there is no search (Uncommitted Changes tab)', () => {
    const html = render('fileStatus');
    expect(count(html, 'header-filter')).toBe(0);
    expect(count(html, 'header-right')).toBe(1);
  });

  it('shows ▾ on the branch name only', () => {
    const html = render('history');
    expect(count(html, 'menu-btn-caret')).toBe(1);
    expect(at(html, 'menu-btn-caret')).toBeGreaterThan(at(html, 'head-status'));
  });

  it('puts ↓ and ↑ together in one outlined group of buttons', () => {
    const html = render('history', { ahead: 1, behind: 2 });
    expect(count(html, 'sync-group')).toBe(1);
    expect(count(html, 'sync')).toBe(2);
    const group = html.slice(at(html, 'sync-group'));
    expect(group.indexOf('↓2')).toBeGreaterThan(0);
    expect(group.indexOf('↑1')).toBeGreaterThan(group.indexOf('↓2'));
    // The sync buttons are not count badges
    expect(count(html, 'count')).toBe(0);
  });

  it('shows no sync group when the branch is in sync', () => {
    expect(count(render('history'), 'sync-group')).toBe(0);
  });

  it('labels the number on the Uncommitted Changes tab', () => {
    setLang('en');
    useStore.setState({ status: { staged: [], unstaged: [{ path: 'a.ts' }, { path: 'b.ts' }], conflicted: [], untracked: [] } as never });
    const html = render('history');
    expect(html).toContain(`class="count" title="2 changed file(s)">2</span>`);
  });

  it('shows the branch being compared on the Compare tab', () => {
    expect(count(render('history'), 'tab-ref')).toBe(0);
    useStore.setState({ ui: { ...useStore.getState().ui, compareLast: { target: 'feature/login', base: 'main', mode: 'mergeBase' } } });
    const html = render('history');
    expect(count(html, 'tab-ref')).toBe(1);
    expect(html).toContain('class="tab-ref" title="feature/login">feature/login</span>');
    // It is on the Compare tab, the last of the three
    expect(at(html, 'tab-ref')).toBeGreaterThan(html.indexOf('codicon-git-compare'));
  });
});

describe('menu labels', () => {
  it('say what the branch and tag items do', () => {
    setLang('ja');
    expect(t('menu.branch')).toBe('ブランチを作成／削除…');
    expect(t('menu.tag')).toBe('タグを作成…');
    expect(t('tab.changedFiles', '3')).toBe('変更されたファイル 3 件');
    setLang('en');
    expect(t('menu.branch')).toBe('Create or Delete Branch…');
    expect(t('menu.tag')).toBe('Create Tag…');
  });
});
