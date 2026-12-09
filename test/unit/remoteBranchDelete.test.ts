import { describe, expect, it } from 'vitest';
import type { PullRequestInfo, RefInfo, RemoteInfo } from '../../shared/protocol';
import { defaultBase, mergedRemote, remoteBranchName, remoteDeleteInfo, unmergedRemote } from '../../webview/src/util/remoteBranchDelete';

const sha = (c: string) => c.repeat(40);
const remoteRef = (name: string, extra: Partial<RefInfo> = {}): RefInfo => ({
  kind: 'remote',
  name,
  fullName: `refs/remotes/${name}`,
  sha: sha('a'),
  remote: name.split('/')[0],
  ...extra,
});
const pr = (extra: Partial<PullRequestInfo>): PullRequestInfo => ({ number: 1, title: 't', url: 'u', state: 'merged', headRef: 'x', baseRef: 'main', updatedAt: 0, ...extra });
const origin: RemoteInfo = { name: 'origin', head: 'main' };

describe('remote branch deletion', () => {
  it('names the branch on the remote, also for a remote name with slashes', () => {
    expect(remoteBranchName(remoteRef('origin/feature/x'))).toBe('feature/x');
    expect(remoteBranchName(remoteRef('my/remote/feature', { remote: 'my/remote' }))).toBe('feature');
  });

  it("compares with the remote's default branch, else main or master, else HEAD", () => {
    const refs = [remoteRef('origin/main'), remoteRef('origin/develop'), remoteRef('origin/master'), remoteRef('up/master', { remote: 'up' })];
    expect(defaultBase({ name: 'origin', head: 'develop' }, refs)).toBe('origin/develop');
    expect(defaultBase({ name: 'origin' }, refs)).toBe('origin/main');
    // HEAD points at a branch that has been pruned
    expect(defaultBase({ name: 'origin', head: 'gone' }, refs)).toBe('origin/main');
    expect(defaultBase({ name: 'up' }, refs)).toBe('up/master');
    expect(defaultBase({ name: 'none' }, refs)).toBe('HEAD');
    expect(defaultBase(undefined, refs)).toBe('HEAD');
  });

  it('protects the default branch and the base, which are never selected as merged', () => {
    const refs = [remoteRef('origin/main'), remoteRef('origin/release')];
    const info = (ref: RefInfo, base: string) => remoteDeleteInfo(ref, { unmerged: 0, pr: undefined, remote: origin, base, refs });
    expect(info(refs[0], 'origin/main').protected).toBe('default');
    expect(info(refs[0], 'origin/release').protected).toBe('default');
    expect(info(refs[1], 'origin/release').protected).toBe('base');
    expect(info(refs[1], 'origin/main').protected).toBeUndefined();
    expect(mergedRemote(info(refs[0], 'origin/main'))).toBe(false);
    expect(mergedRemote(info(refs[1], 'origin/release'))).toBe(false);
    expect(mergedRemote(info(refs[1], 'origin/main'))).toBe(true);
  });

  it('counts a branch whose PR is merged as merged while the branch is where the PR left it (squash and rebase merges)', () => {
    const ref = remoteRef('origin/x');
    const info = (p: PullRequestInfo | undefined, unmerged: number | undefined) => remoteDeleteInfo(ref, { unmerged, pr: p, remote: origin, base: 'origin/main', refs: [ref] });
    expect(mergedRemote(info(pr({ headSha: sha('a') }), 3))).toBe(true);
    expect(unmergedRemote(info(pr({ headSha: sha('a') }), 3))).toBe(false);
    // Pushed to after the PR was merged: those commits are in no PR
    expect(mergedRemote(info(pr({ headSha: sha('b') }), 3))).toBe(false);
    expect(unmergedRemote(info(pr({ headSha: sha('b') }), 3))).toBe(true);
    // A service that does not tell the head commit
    expect(mergedRemote(info(pr({}), 3))).toBe(true);
    expect(mergedRemote(info(pr({ state: 'closed', headSha: sha('a') }), 3))).toBe(false);
    expect(mergedRemote(info(pr({ state: 'open', headSha: sha('a') }), 3))).toBe(false);
    // Merged by ancestry without a PR; not known yet
    expect(mergedRemote(info(undefined, 0))).toBe(true);
    expect(mergedRemote(info(undefined, undefined))).toBe(false);
    expect(unmergedRemote(info(undefined, undefined))).toBe(false);
  });

  it('lists the local branches tracking it', () => {
    const ref = remoteRef('origin/x');
    const refs: RefInfo[] = [
      ref,
      { kind: 'head', name: 'x', fullName: 'refs/heads/x', sha: sha('a'), upstream: 'origin/x' },
      { kind: 'head', name: 'y', fullName: 'refs/heads/y', sha: sha('a'), upstream: 'origin/y' },
    ];
    expect(remoteDeleteInfo(ref, { unmerged: 0, pr: undefined, remote: origin, base: 'HEAD', refs }).locals).toEqual(['x']);
  });
});
