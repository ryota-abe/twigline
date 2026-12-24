import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestInfo, RefInfo, RepoSnapshot } from '../../shared/protocol';
import pkg from '../../package.json';
import { evalWhen } from '../../webview/src/components/DevContextMenu';
import { RefBadges } from '../../webview/src/components/RefBadges';
import { Sidebar } from '../../webview/src/components/Sidebar';
import { useStore } from '../../webview/src/store/store';

// The right-click menu of a branch: a badge in history and in the commit details shows the same items as the sidebar

// Server rendering reads the store's initial state, so the hook is replaced with one that reads the current state (as in header.test.ts)
vi.mock('../../webview/src/store/store', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../webview/src/store/store')>();
  const real = m.useStore;
  const read = <T,>(selector: (s: ReturnType<typeof real.getState>) => T) => selector(real.getState());
  return { ...m, useStore: Object.assign(read, real) };
});

type Context = Record<string, unknown>;

const sha = 'a'.repeat(40);
const local = (name: string, isHead = false): RefInfo => ({ kind: 'head', name, fullName: `refs/heads/${name}`, sha, isHead });
const remote = (name: string): RefInfo => ({ kind: 'remote', name, fullName: `refs/remotes/${name}`, sha, remote: 'origin' });
const refs = [local('main', true), local('topic'), local('merged'), remote('origin/main'), remote('origin/topic'), remote('origin/merged')];

const pr = (number: number, state: PullRequestInfo['state'], headRef: string): PullRequestInfo => ({
  number,
  title: headRef,
  url: `https://example.com/${number}`,
  state,
  headRef,
  baseRef: 'main',
  updatedAt: 0,
});
const open = pr(1, 'open', 'topic');
const merged = pr(2, 'merged', 'merged');

const initial = useStore.getState();
afterEach(() => useStore.setState(initial, true));

function setup(remotes: string[]) {
  useStore.setState({
    boot: { repo: 'r', root: '/r' },
    snapshot: { refs, remotes: remotes.map((name) => ({ name })), stashes: [], submodules: [] } as unknown as RepoSnapshot,
    pullRequests: {
      status: 'ok',
      byRef: { 'refs/heads/topic': open, 'refs/remotes/origin/topic': open, 'refs/heads/merged': merged, 'refs/remotes/origin/merged': merged },
    },
    ui: { ...initial.ui, collapsed: { remotes: false } },
  });
}

/** Contexts of the branches in the HTML, by section and name */
function branchContexts(html: string): Record<string, Context> {
  const list = [...html.matchAll(/data-vscode-context="([^"]*)"/g)].map((m) => JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) as Context);
  return Object.fromEntries(list.filter((c) => String(c.webviewSection).startsWith('branch.')).map((c) => [`${c.webviewSection} ${c.ref}`, c]));
}

const sidebar = () => branchContexts(renderToStaticMarkup(createElement(Sidebar)));
const badges = () => branchContexts(renderToStaticMarkup(createElement(RefBadges, { refs, menu: true })));

/** Commands of the menu, evaluated with the when clauses of package.json. outer is the context of the elements around it */
function menu(ctx: Context, outer: Context = {}): string[] {
  const merged: Context = { ...outer, ...ctx, webviewId: 'twigline.repository' };
  return pkg.contributes.menus['webview/context'].filter((m) => evalWhen(m.when, merged)).map((m) => m.command);
}

describe('branch menu', () => {
  it.each([[['origin']], [[]]])('is the same on a badge as in the sidebar (remotes: %j)', (remotes: string[]) => {
    setup(remotes);
    const side = sidebar();
    const badge = badges();
    expect(Object.keys(side)).toHaveLength(remotes.length ? 6 : 3);
    for (const [key, ctx] of Object.entries(side)) {
      expect(badge[key], key).toEqual(ctx);
      expect(menu(badge[key]), key).toEqual(menu(ctx));
    }
  });

  it('depends on the branch, not on the commit of the history row around the badge', () => {
    setup(['origin']);
    const badge = badges();
    // On the row of HEAD, a branch other than the current one can still be checked out
    const row = { webviewSection: 'commit', sha, twiglineIsHead: true, twiglineIsMerge: false };
    const topic = menu(badge['branch.local topic'], row);
    expect(topic).toEqual(
      expect.arrayContaining(['twigline.branch.checkout', 'twigline.branch.merge', 'twigline.branch.rebase', 'twigline.branch.delete', 'twigline.branch.openPullRequest']),
    );
    expect(topic).not.toContain('twigline.branch.createPullRequest');
    expect(topic.every((c) => c.startsWith('twigline.branch.'))).toBe(true);
    const main = menu(badge['branch.local main'], row);
    expect(main).toContain('twigline.branch.push');
    expect(main).toContain('twigline.branch.createPullRequest');
    expect(main).not.toContain('twigline.branch.checkout');
    expect(main).not.toContain('twigline.branch.delete');
  });

  it('offers the actions of a remote branch on its badge', () => {
    setup(['origin']);
    const badge = badges();
    expect(badge['branch.remote origin/merged']).toMatchObject({ ref: 'origin/merged', remote: 'origin' });
    const items = menu(badge['branch.remote origin/merged']);
    for (const c of ['checkout', 'createBranch', 'merge', 'compare', 'browseFiles', 'delete', 'openPullRequest', 'createPullRequest', 'openInBrowser', 'copyName']) {
      expect(items).toContain(`twigline.remoteBranch.${c}`);
    }
  });
});
