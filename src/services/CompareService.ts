import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { BranchComparison, CompareMode, CompareSide, RefComparison, Sha } from '../../shared/protocol';
import { parseRawNumstat } from '../git/parsers/diffTree';
import { LOG_FORMAT, parseLog } from '../git/parsers/log';
import type { RepoModel } from '../repo/RepoModel';

// How two commits relate, for the dialogs that show what an operation would do before it runs.
// Only reads the repository (merge-tree --write-tree writes objects, but no refs, index or working tree).

/** Upper limit of incomingFiles */
const MAX_FILES = 2000;
/** Upper limits of the files and commits of a comparison of branches (the same limit as the changed files of a commit) */
const MAX_COMPARE_FILES = 2000;
const MAX_COMPARE_COMMITS = 1000;

export class CompareService {
  constructor(private readonly repo: RepoModel) {}

  async compare(ours: string, theirs: string, opts: { files?: boolean; conflicts?: boolean } = {}, signal?: AbortSignal): Promise<RefComparison | null> {
    const [a, b] = await Promise.all([this.resolve(ours, signal), this.resolve(theirs, signal)]);
    if (!a || !b) return null;
    const runner = this.repo.runner;
    const [counts, base] = await Promise.all([
      runner.run(['rev-list', '--left-right', '--count', `${a}...${b}`], { signal }),
      runner.run(['merge-base', a, b], { signal, noThrow: true }),
    ]);
    const [ahead, behind] = counts.stdout.toString('utf8').trim().split(/\s+/).map(Number);
    const mergeBase = base.exitCode === 0 ? base.stdout.toString('utf8').trim() : null;
    const result: RefComparison = { ours: a, theirs: b, ahead: ahead || 0, behind: behind || 0, mergeBase };

    if (opts.files && mergeBase && result.behind > 0) {
      const res = await runner.run(['diff', '--name-only', '-z', '--no-renames', mergeBase, b], { signal });
      const files = splitNul(res.stdout);
      result.incomingFiles = files.slice(0, MAX_FILES);
      if (files.length > MAX_FILES) result.incomingFilesTruncated = true;
      const ignored = await this.ignoredAmong(result.incomingFiles, signal);
      if (ignored.length > 0) result.incomingIgnored = ignored;
    }
    if (opts.conflicts && result.ahead > 0 && result.behind > 0) {
      result.conflicts = mergeBase && this.repo.features.mergeTree ? await this.conflicts(a, b, signal) : null;
    }
    return result;
  }

  /** The paths among these that are ignored files present in the working tree */
  private async ignoredAmong(paths: string[], signal?: AbortSignal): Promise<string[]> {
    if (paths.length === 0) return [];
    // Ignored directories come as one entry ("node_modules/"), so this stays small; the paths are matched here instead of
    // being passed as pathspecs, which would not fit on a command line
    const res = await this.repo.runner.run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { signal, noThrow: true });
    if (res.exitCode !== 0) return [];
    const entries = splitNul(res.stdout);
    if (entries.length === 0) return [];
    const files = new Set(entries.filter((e) => !e.endsWith('/')));
    const dirs = entries.filter((e) => e.endsWith('/'));
    return paths.filter((p) => files.has(p) || (dirs.some((d) => p.startsWith(d)) && existsSync(path.join(this.repo.root, p))));
  }

  /**
   * ahead / behind of each ref against one base commit (ahead: commits only the ref has). One for-each-ref on git 2.41+,
   * else a rev-list per ref. Refs that do not exist are left out; null when the base does not resolve
   */
  async aheadBehind(base: string, refs: string[], signal?: AbortSignal): Promise<Record<string, { ahead: number; behind: number }> | null> {
    const b = await this.resolve(base, signal);
    if (!b) return null;
    const out: Record<string, { ahead: number; behind: number }> = {};
    if (refs.length === 0) return out;
    const runner = this.repo.runner;
    if (this.repo.features.aheadBehind) {
      // The arguments are patterns, which also match refs under them (refs/heads/a matches refs/heads/a/b), so keep only the ones asked for
      const wanted = new Set(refs);
      const res = await runner.run(['for-each-ref', `--format=%(refname)%00%(ahead-behind:${b})`, '--end-of-options', ...refs], { signal });
      for (const line of res.stdout.toString('utf8').split('\n')) {
        const [ref, counts] = line.split('\0');
        if (!counts || !wanted.has(ref)) continue;
        const [ahead, behind] = counts.split(' ').map(Number);
        out[ref] = { ahead, behind };
      }
      return out;
    }
    await Promise.all(
      refs.map(async (ref) => {
        const res = await runner.run(['rev-list', '--left-right', '--count', `${ref}...${b}`, '--'], { signal, noThrow: true });
        if (res.exitCode !== 0) return;
        const [ahead, behind] = res.stdout.toString('utf8').trim().split(/\s+/).map(Number);
        out[ref] = { ahead, behind };
      }),
    );
    return out;
  }

  /**
   * Commits reachable from `from` but not from `to` that no branch, tag or remote branch other than `branch` has:
   * those that only the reflog keeps once `branch` is moved from `from` to `to` (reset). null when a side does not resolve
   */
  async exclusive(from: string, to: string, branch: string | undefined, signal?: AbortSignal): Promise<number | null> {
    const [a, b] = await Promise.all([this.resolve(from, signal), this.resolve(to, signal)]);
    if (!a || !b) return null;
    // --exclude takes the name without refs/heads/ for --branches (a branch name has no glob characters)
    const res = await this.repo.runner.run(['rev-list', '--count', a, `^${b}`, '--not', ...(branch ? [`--exclude=${branch}`] : []), '--branches', '--tags', '--remotes'], { signal });
    return Number(res.stdout.toString('utf8').trim()) || 0;
  }

  /**
   * Compare two branches (or any two commits) without checking out: the commits only the target has and the files changed.
   * mergeBase mode diffs from the merge base (base...target); tips mode diffs the two tips (base target).
   * Without base, only the target is resolved (for looking at its files). null when a side does not resolve to a commit
   */
  async branches(target: string, base: string | undefined, mode: CompareMode, signal?: AbortSignal): Promise<BranchComparison | null> {
    const [t, b, lastFetch] = await Promise.all([this.resolve(target, signal), base ? this.resolve(base, signal) : Promise.resolve(null), this.lastFetch()]);
    if (!t || (base && !b)) return null;
    const targetSide: CompareSide = { ref: target, sha: t };
    const fetched = lastFetch === undefined ? {} : { lastFetch };
    if (!base || !b) {
      return { target: targetSide, base: null, mode, mergeBase: null, from: null, commits: [], ahead: 0, behind: 0, files: [], ...fetched };
    }
    const runner = this.repo.runner;
    const [counts, mb, log] = await Promise.all([
      runner.run(['rev-list', '--left-right', '--count', `${b}...${t}`], { signal }),
      runner.run(['merge-base', b, t], { signal, noThrow: true }),
      // One more than the limit, to tell whether there are more
      runner.run(['log', '-z', `--format=${LOG_FORMAT}`, `--max-count=${MAX_COMPARE_COMMITS + 1}`, `${b}..${t}`, '--'], { signal }),
    ]);
    const [behind, ahead] = counts.stdout.toString('utf8').trim().split(/\s+/).map(Number);
    const mergeBase = mb.exitCode === 0 ? mb.stdout.toString('utf8').trim() : null;
    const from = mode === 'mergeBase' && mergeBase ? mergeBase : b;
    const filesOut = await runner.run(['diff', '--raw', '--numstat', '-z', '-M', '--no-color', '--no-ext-diff', from, t, '--'], { signal });
    const allFiles = parseRawNumstat(filesOut.stdout);
    const rows = parseLog(log.stdout);
    const result: BranchComparison = {
      target: targetSide,
      base: { ref: base, sha: b },
      mode,
      mergeBase,
      from,
      commits: rows.slice(0, MAX_COMPARE_COMMITS),
      ahead: ahead || 0,
      behind: behind || 0,
      files: allFiles.slice(0, MAX_COMPARE_FILES),
      ...fetched,
    };
    if (rows.length > MAX_COMPARE_COMMITS) result.commitsTruncated = true;
    if (allFiles.length > MAX_COMPARE_FILES) result.filesTruncated = true;
    return result;
  }

  /** When the repository last fetched (UNIX seconds): the time FETCH_HEAD was written. undefined when it never fetched */
  async lastFetch(): Promise<number | undefined> {
    // FETCH_HEAD belongs to each worktree; a fetch in another worktree writes its own, so take the newest
    const times = await Promise.all(
      [...new Set([this.repo.gitDir, this.repo.commonDir])].map((dir) =>
        stat(path.join(dir, 'FETCH_HEAD')).then(
          (s) => Math.floor(s.mtimeMs / 1000),
          () => undefined,
        ),
      ),
    );
    const known = times.filter((x): x is number => x !== undefined);
    return known.length > 0 ? Math.max(...known) : undefined;
  }

  /** The commit a revision names. null when it does not resolve */
  async resolve(rev: string, signal?: AbortSignal): Promise<Sha | null> {
    const res = await this.repo.runner.run(['rev-parse', '-q', '--verify', '--end-of-options', `${rev}^{commit}`], { signal, noThrow: true });
    return res.exitCode === 0 ? res.stdout.toString('utf8').trim() : null;
  }

  /** Paths a merge would conflict in. Exit code 1 means conflicts; the output is the tree, then the paths (NUL separated) */
  private async conflicts(a: Sha, b: Sha, signal?: AbortSignal): Promise<string[] | null> {
    const res = await this.repo.runner.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', a, b], { signal, noThrow: true });
    if (res.exitCode === 0) return [];
    if (res.exitCode !== 1) return null;
    return [...new Set(splitNul(res.stdout).slice(1))];
  }
}

function splitNul(buf: Buffer): string[] {
  return buf
    .toString('utf8')
    .split('\0')
    .filter((s) => s.length > 0);
}
