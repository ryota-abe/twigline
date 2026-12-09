import type { PullRequestInfo, RefInfo, RemoteInfo } from '../../../shared/protocol';

// Whether deleting a remote branch is safe: merged into a base branch, by ancestry or by a merged pull request.
// Deleting a remote branch has no safeguard like git branch -d, so this is what the dialog warns with.

export interface RemoteDeleteInfo {
  /** Commits the base does not have; undefined until known */
  unmerged?: number;
  /**
   * Its pull request is merged and the branch is still where the PR left it. A squash or rebase merge leaves the commits
   * out of the base, so ancestry alone would call such a branch unmerged
   */
  prMerged: boolean;
  /** Not offered for deletion: the remote's default branch, or the branch the others are compared with */
  protected?: 'default' | 'base';
  /** Local branches that track it (they stay, with their upstream gone) */
  locals: string[];
}

/** Branch name on the remote without the remote (origin/feature/x -> feature/x) */
export function remoteBranchName(ref: RefInfo): string {
  const remote = ref.remote ?? ref.name.split('/')[0];
  return ref.name.slice(remote.length + 1);
}

/**
 * Default base for a remote: its default branch (refs/remotes/<remote>/HEAD), else main or master on it, else HEAD.
 * A remote branch name (origin/main) or 'HEAD'
 */
export function defaultBase(remote: RemoteInfo | undefined, refs: readonly RefInfo[]): string {
  if (!remote) return 'HEAD';
  const has = (branch: string) => refs.some((r) => r.kind === 'remote' && r.remote === remote.name && r.name === `${remote.name}/${branch}`);
  const found = [remote.head, 'main', 'master'].find((b) => b && has(b));
  return found ? `${remote.name}/${found}` : 'HEAD';
}

export function remoteDeleteInfo(
  ref: RefInfo,
  opts: { unmerged: number | undefined; pr: PullRequestInfo | undefined; remote: RemoteInfo | undefined; base: string; refs: readonly RefInfo[] },
): RemoteDeleteInfo {
  const { pr, remote, base } = opts;
  const prMerged = pr?.state === 'merged' && (!pr.headSha || pr.headSha === ref.sha);
  const isDefault = !!remote?.head && ref.name === `${remote.name}/${remote.head}`;
  const locals = opts.refs.filter((r) => r.kind === 'head' && r.upstream === ref.name).map((r) => r.name);
  return {
    unmerged: opts.unmerged,
    prMerged,
    ...(isDefault ? { protected: 'default' as const } : ref.name === base ? { protected: 'base' as const } : {}),
    locals,
  };
}

/** What "Select Merged" picks: merged into the base, or through a merged pull request; never the default branch or the base */
export function mergedRemote(info: RemoteDeleteInfo): boolean {
  return !info.protected && (info.unmerged === 0 || info.prMerged);
}

/** Chosen although the base lacks some of its commits and no merged PR covers them: those commits may be lost */
export function unmergedRemote(info: RemoteDeleteInfo): boolean {
  return !info.prMerged && (info.unmerged ?? 0) > 0;
}
