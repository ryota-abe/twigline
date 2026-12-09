import { existsSync, readFileSync } from 'node:fs';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ChangeKind, OpResult, Operation } from '../../shared/protocol';
import { GitError } from '../git/errors';
import { formatCommand, type QueueKind } from '../git/GitRunner';
import { ALL_KINDS, type RepoModel } from '../repo/RepoModel';
import { firstTodoLine } from '../repo/sequence';

// op/run. Breaks an operation into steps (git commands or host-side work) and runs them in order.
// With dryRun nothing is run; only the list of commands shown at the bottom of the dialog is returned.

export type Step =
  | {
      type: 'git';
      args: string[];
      queue: QueueKind;
      /** Needs authentication (attach askpass) */
      auth?: boolean;
      alsoWrite?: boolean;
      stdin?: string | Buffer;
      okExitCodes?: number[];
      /** Progress title (network operations) */
      progress?: string;
      /** Attach the editor environment for interactive rebase */
      rebaseEditor?: boolean;
      env?: Record<string, string>;
      /** Steps to run instead when the step fails in a way that counts as done; undefined lets the failure through */
      recover?: (e: GitError) => Step[] | undefined;
    }
  | { type: 'fn'; describe: string; run: () => Promise<void> };

export interface RunOpOptions {
  dryRun?: boolean;
  /** Whether the user started the operation (periodic fetch does not ask for credentials) */
  interactive?: boolean;
  signal?: AbortSignal;
  opId?: string;
}

const SHA_RE = /^[0-9a-f]{4,64}$/i;

export function assertRef(name: string, what = 'ref'): string {
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\s\0~^:?*[\\]|\.\.|@\{/.test(name)) {
    throw new GitError('invalid', `Invalid ${what}: ${name}`);
  }
  return name;
}

/** A ref or revision (stash@{n} and HEAD~1 are not accepted; only SHAs, branch names and tag names) */
export function assertRev(rev: string): string {
  if (SHA_RE.test(rev)) return rev;
  return assertRef(rev, 'revision');
}

function assertSha(sha: string): string {
  if (!SHA_RE.test(sha)) throw new GitError('invalid', `Invalid commit: ${sha}`);
  return sha;
}

function assertRemote(name: string): string {
  if (!name || name.startsWith('-') || /[\s\0]/.test(name)) throw new GitError('invalid', `Invalid remote: ${name}`);
  return name;
}

type GitStep = Extract<Step, { type: 'git' }>;

/** A local write */
function w(args: string[], extra: Partial<GitStep> = {}): Step {
  return { type: 'git', args, queue: 'write', ...extra };
}

/** A network operation: may ask for credentials and shows its progress */
function net(args: string[], progress: string, extra: Partial<GitStep> = {}): Step {
  return { type: 'git', args, queue: 'net', auth: true, progress, ...extra };
}

/**
 * Deletes branches on a remote with one push. A branch that is already deleted on the remote (e.g. when its PR was merged)
 * while its remote-tracking ref is still here, because nothing has pruned it since, is gone as asked: only the stale ref is removed.
 * git refuses the whole push when any branch is missing, so the rest are pushed again without those
 */
function deleteRemoteBranches(remote: string, branches: readonly string[]): Step {
  const names = branches.map((b) => assertRef(b, 'branch name'));
  return net(['push', '--progress', '--delete', '--end-of-options', assertRemote(remote), ...names], `Deleting ${names.map((b) => `${remote}/${b}`).join(', ')}`, {
    recover: (e) => {
      const missing = missingRemoteRefs(e.details.stderr ?? '', names);
      if (missing.length === 0) return undefined;
      const rest = names.filter((b) => !missing.includes(b));
      return [...missing.map((b) => w(['update-ref', '-d', `refs/remotes/${remote}/${b}`])), ...(rest.length > 0 ? [deleteRemoteBranches(remote, rest)] : [])];
    },
  });
}

/** Branches git push --delete refused because the remote does not have them ("unable to delete 'x': remote ref does not exist") */
export function missingRemoteRefs(stderr: string, branches: readonly string[]): string[] {
  const missing = new Set<string>();
  for (const m of stderr.matchAll(/unable to delete '(.+?)': remote ref does not exist/g)) missing.add(m[1].replace(/^refs\/heads\//, ''));
  return branches.filter((b) => missing.has(b));
}

function kindsFor(op: Operation): ChangeKind[] {
  switch (op.kind) {
    case 'fetch':
      return ['refs'];
    case 'remote/add':
    case 'remote/edit':
    case 'remote/remove':
    case 'config/user':
      return ['config', 'refs'];
    case 'gitignore/add':
    case 'discard':
    case 'conflict/resolve':
    case 'conflict/mark':
      return ['status', 'sequence'];
    case 'stash/push':
    case 'stash/apply':
    case 'stash/drop':
      return ['stash', 'status', 'sequence'];
    default:
      return ALL_KINDS;
  }
}

export class OpsService {
  constructor(private readonly repo: RepoModel) {}

  async run(op: Operation, opts: RunOpOptions = {}): Promise<OpResult> {
    if (opts.dryRun || !isSequenceOp(op)) return this.runSteps(op, opts);
    const inProgress = this.repo.snapshot.readSequence() !== null;
    try {
      return await this.runSteps(op, opts);
    } catch (e) {
      // A rebase, cherry-pick or revert that fails on a commit (e.g. a file in the way) stops partway, so running the
      // operation again would only say one is in progress; tell the webview to continue it instead
      if (e instanceof GitError && !inProgress && this.canContinue()) e.details.sequenceStopped = true;
      throw e;
    }
  }

  /** Whether the operation in progress can be continued once what stopped it is out of the way */
  private canContinue(): boolean {
    const seq = this.repo.snapshot.readSequence();
    if (seq?.kind === 'rebase') return true;
    if (seq?.kind !== 'cherry-pick' && seq?.kind !== 'revert') return false;
    // With --no-commit the commits applied so far stay in the index, and git refuses to continue with a dirty index
    try {
      return !/^\s*no-commit\s*=\s*true\s*$/m.test(readFileSync(path.join(this.repo.gitDir, 'sequencer', 'opts'), 'utf8'));
    } catch {
      return true;
    }
  }

  private async runSteps(op: Operation, opts: RunOpOptions): Promise<OpResult> {
    if (op.kind === 'rebase/interactive' && !opts.dryRun) {
      return this.repo.rebase.run(op.base, op.todo, opts);
    }
    const steps = await this.plan(op);
    const commands = steps.map((s) => (s.type === 'git' ? formatCommand(s.args) : s.describe));
    if (opts.dryRun) return { commands };
    return this.repo.runOp(kindsFor(op), async () => {
      const stashBefore = op.kind === 'stash/push' ? await this.stashTop() : undefined;
      if ((op.kind === 'stash/apply' || op.kind === 'stash/drop' || op.kind === 'stash/branch') && op.sha) await this.assertStashAt(op.index, op.sha);
      const output = await this.execute(steps, opts, op);
      // A fetch that got through no longer needs the "authentication required" mark from a periodic fetch
      if (op.kind === 'fetch') {
        if (op.remote === '*') this.repo.snapshot.authRequired.clear();
        else this.repo.snapshot.authRequired.delete(op.remote);
      }
      const nothingStashed = op.kind === 'stash/push' && (await this.stashTop()) === stashBefore ? true : undefined;
      const stopped = this.repo.snapshot.readSequence() !== null && isSequenceOp(op) ? true : undefined;
      const autostashConflict = !stopped && (autostashConflicted(output) || (mayAutostash(op) && (await this.hasUnmerged())));
      return { commands, message: undefined, stopped, nothingStashed, autostashConflict: autostashConflict || undefined };
    });
  }

  /** Refuse to go on when the stash at this index is no longer the one the user chose (the indexes shift when a stash is added or dropped) */
  private async assertStashAt(index: number, sha: string): Promise<void> {
    const res = await this.repo.runner.run(['rev-parse', '-q', '--verify', `stash@{${Math.trunc(index)}}`], { queue: 'read', okExitCodes: [0, 1, 128], noThrow: true });
    if (res.stdout.toString('utf8').trim() !== assertSha(sha)) {
      throw new GitError('invalid', `stash@{${Math.trunc(index)}} is no longer the stash that was selected (the stash list has changed). Check the list and try again`);
    }
  }

  /** Whether the index has unmerged entries (conflicts) */
  private async hasUnmerged(): Promise<boolean> {
    const res = await this.repo.runner.run(['ls-files', '--unmerged', '-z'], { queue: 'read', noThrow: true });
    return res.exitCode === 0 && res.stdout.length > 0;
  }

  /** The newest stash ('' when there is none). git stash push exits 0 without saving anything when there is nothing to stash */
  private async stashTop(): Promise<string> {
    const res = await this.repo.runner.run(['rev-parse', '-q', '--verify', 'refs/stash'], { queue: 'read', okExitCodes: [0, 1] });
    return res.stdout.toString('utf8').trim();
  }

  /** The paths among these that git ignores (tracked files are never reported as ignored) */
  private async ignoredPaths(paths: string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    // check-ignore refuses the literal pathspec magic; it matches the paths as given anyway
    const res = await this.repo.runner.run(['check-ignore', '-z', '--stdin'], {
      queue: 'read',
      stdin: Buffer.from(paths.join('\0') + '\0'),
      okExitCodes: [0, 1],
      env: { GIT_LITERAL_PATHSPECS: '0' },
    });
    return res.stdout.toString('utf8').split('\0').filter(Boolean);
  }

  /** Run the steps in order. Stop at the first failure. Returns what the git commands wrote to stderr */
  async execute(steps: Step[], opts: RunOpOptions, op?: Operation): Promise<string> {
    let output = '';
    for (const step of steps) {
      if (opts.signal?.aborted) throw new GitError('cancelled', 'Cancelled');
      if (step.type === 'fn') {
        await step.run();
        continue;
      }
      try {
        output += await this.runGitStep(step, opts, op);
      } catch (e) {
        const instead = step.recover && e instanceof GitError ? step.recover(e) : undefined;
        if (!instead) throw e;
        output += await this.execute(instead, opts, op);
      }
    }
    return output;
  }

  private async runGitStep(step: GitStep, opts: RunOpOptions, op?: Operation): Promise<string> {
    const env: Record<string, string> = { ...step.env };
    const disposables: { dispose(): void }[] = [];
    const interactive = opts.interactive !== false;
    try {
      if (step.auth) {
        const auth = await this.repo.helpers.authEnv((prompt) => this.repo.env.askpass(prompt, { interactive, repo: this.repo.id }));
        disposables.push(auth);
        Object.assign(env, auth.env);
      }
      if (step.rebaseEditor) {
        const ed = await this.repo.rebase.editorEnv();
        disposables.push(ed);
        Object.assign(env, ed.env);
      }
      const runOnce = (signal?: AbortSignal, report?: (m: string, p?: number) => void) =>
        this.repo.runner.run(step.args, {
          queue: step.queue,
          alsoWrite: step.alsoWrite,
          stdin: step.stdin,
          okExitCodes: step.okExitCodes,
          env,
          signal,
          onProgress: report
            ? (p) => {
                report(p.message, p.percent);
                if (opts.opId) {
                  this.repo.env.postEvent(this.repo.id, {
                    type: 'op/progress',
                    opId: opts.opId,
                    title: step.progress ?? '',
                    message: p.message,
                    percent: p.percent,
                  });
                }
              }
            : undefined,
        });

      let output = '';
      const collect = (r: { stdout: Buffer; stderr: string }) => {
        output = `${r.stderr}\n${r.stdout.subarray(0, 4096).toString('utf8')}\n`;
      };
      if (step.progress && interactive) {
        await this.repo.env.withProgress(step.progress, true, async (report, cancel) => {
          const ctrl = new AbortController();
          const abort = () => ctrl.abort();
          cancel.addEventListener('abort', abort);
          opts.signal?.addEventListener('abort', abort);
          try {
            collect(await runOnce(ctrl.signal, report));
          } finally {
            cancel.removeEventListener('abort', abort);
            opts.signal?.removeEventListener('abort', abort);
          }
        });
      } else {
        collect(await runOnce(opts.signal, step.progress ? () => undefined : undefined));
      }
      return output;
    } catch (e) {
      if (e instanceof GitError && e.category === 'auth' && !interactive && op?.kind === 'fetch') {
        this.repo.snapshot.authRequired.add(op.remote);
      }
      if (e instanceof Error && e.name === 'AbortError') throw new GitError('cancelled', 'Cancelled');
      throw e;
    } finally {
      for (const d of disposables) d.dispose();
    }
  }

  /** Turn an operation into a sequence of git commands */
  async plan(op: Operation): Promise<Step[]> {
    switch (op.kind) {
      case 'checkout': {
        if (op.createTracking) {
          return [w(['switch', '-c', assertRef(op.createTracking, 'branch name'), '--track', '--end-of-options', assertRev(op.ref)])];
        }
        const snap = await this.repo.snapshot.get();
        const isLocal = snap.refs.some((r) => r.kind === 'head' && r.name === op.ref);
        if (isLocal && !op.detach) return [w(['switch', '--end-of-options', assertRef(op.ref, 'branch name')])];
        return [w(['switch', '--detach', '--end-of-options', assertRev(op.ref)])];
      }

      case 'branch/create': {
        // git makes a branch started from a remote branch track it (branch.autoSetupMerge). Under another name that is a trap:
        // "feature" started from origin/main would be pushed to, and deleted together with, origin/main
        const snap = await this.repo.snapshot.get();
        const from = snap.refs.find((r) => r.kind === 'remote' && r.name === op.start);
        const remote = from && snap.remotes.find((r) => from.name.startsWith(r.name + '/'));
        const noTrack = from && from.name.slice((remote?.name ?? from.name.split('/')[0]).length + 1) !== op.name ? ['--no-track'] : [];
        return op.checkout
          ? [w(['switch', ...noTrack, '-c', assertRef(op.name, 'branch name'), '--end-of-options', assertRev(op.start)])]
          : [w(['branch', ...noTrack, '--end-of-options', assertRef(op.name, 'branch name'), assertRev(op.start)])];
      }

      case 'branch/delete': {
        const steps: Step[] = [];
        if (op.names.length > 0) steps.push(w(['branch', op.force ? '-D' : '-d', '--end-of-options', ...op.names.map((n) => assertRef(n, 'branch name'))]));
        // One push per remote
        const byRemote = new Map<string, string[]>();
        for (const rb of op.remoteBranches ?? []) byRemote.set(rb.remote, [...(byRemote.get(rb.remote) ?? []), rb.branch]);
        for (const [remote, branches] of byRemote) steps.push(deleteRemoteBranches(remote, branches));
        return steps;
      }

      case 'branch/rename':
        return [w(['branch', '-m', '--end-of-options', assertRef(op.from, 'branch name'), assertRef(op.to, 'branch name')])];

      case 'branch/setUpstream':
        return op.upstream
          ? [w(['branch', `--set-upstream-to=${assertRef(op.upstream, 'upstream')}`, '--end-of-options', assertRef(op.branch, 'branch name')])]
          : [w(['branch', '--unset-upstream', '--end-of-options', assertRef(op.branch, 'branch name')])];

      case 'remoteBranch/delete':
        return [deleteRemoteBranches(op.remote, op.branches)];

      case 'merge': {
        if (op.squash && op.noFastForward) throw new GitError('invalid', 'Squash cannot be combined with --no-ff');
        const args = ['merge', '--no-edit'];
        if (op.noFastForward) args.push('--no-ff');
        if (op.squash) args.push('--squash');
        if (!op.commit && !op.squash) args.push('--no-commit');
        if (op.autostash) {
          if (!this.repo.features.pullAutostash) throw new GitError('invalid', 'git 2.27 or later is required for --autostash');
          args.push('--autostash');
        }
        args.push('--end-of-options', assertRev(op.ref));
        return [w(args)];
      }

      case 'rebase': {
        const args = ['rebase'];
        if (op.autostash) args.push('--autostash');
        if (op.updateRefs && this.repo.features.updateRefs) args.push('--update-refs');
        args.push('--end-of-options', assertRev(op.onto));
        return [w(args)];
      }

      case 'cherry-pick': {
        if (op.shas.length === 0) throw new GitError('invalid', 'No commits selected');
        const shas = op.shas.map(assertSha);
        const merges = await Promise.all(shas.map(async (s) => (await this.repo.diff.parentsOf(s)).length > 1));
        const args = ['cherry-pick'];
        if (op.noCommit) args.push('-n');
        // A merge commit is based on its first parent (since 2.21, -m 1 can also be given for non-merge commits)
        if (merges.some(Boolean)) args.push('-m', '1');
        args.push('--end-of-options', ...shas);
        return [w(args)];
      }

      case 'revert': {
        if (op.shas.length === 0) throw new GitError('invalid', 'No commits selected');
        const shas = op.shas.map(assertSha);
        const merges = await Promise.all(shas.map(async (s) => (await this.repo.diff.parentsOf(s)).length > 1));
        const args = ['revert', '--no-edit'];
        // A merge commit is reverted against its first parent (-m 1 is accepted for the other commits too, as for cherry-pick)
        if (merges.some(Boolean)) args.push('-m', '1');
        args.push('--end-of-options', ...shas);
        return [w(args)];
      }

      case 'reset':
        return [w(['reset', `--${op.mode}`, '--end-of-options', assertSha(op.sha)])];

      case 'fetch': {
        const args = ['fetch', '--progress'];
        if (op.prune) args.push('--prune');
        if (op.tags) args.push('--tags');
        if (op.remote === '*') args.push('--all');
        else args.push('--end-of-options', assertRemote(op.remote));
        return [net(args, op.remote === '*' ? 'Fetching all remotes' : `Fetching ${op.remote}`)];
      }

      case 'pull': {
        const remote = assertRemote(op.remote);
        const branch = assertRef(op.branch, 'branch name');
        if (op.into && op.into !== (await this.repo.snapshot.get()).head.branch) {
          // git pull always merges into HEAD, so for a branch that is not checked out, only fast-forward it with fetch
          // (if the branches have diverged, git rejects it with [rejected])
          const into = assertRef(op.into, 'branch name');
          return [
            net(['fetch', '--progress', '--end-of-options', remote, `refs/heads/${branch}:refs/heads/${into}`], `Pulling ${remote}/${branch} into ${into}`, {
              alsoWrite: true,
            }),
          ];
        }
        const args = ['pull', '--progress', op.rebase ? '--rebase' : '--no-rebase'];
        if (op.ffOnly) args.push('--ff-only');
        if (op.autostash) {
          if (!op.rebase && !this.repo.features.pullAutostash) throw new GitError('invalid', 'git 2.27 or later is required for --autostash without --rebase');
          args.push('--autostash');
        }
        args.push(remote, branch);
        return [net(args, `Pulling ${remote}/${branch}`, { alsoWrite: true })];
      }

      case 'push': {
        const mode = this.repo.env.config().forcePushMode;
        // --force-if-includes (git 2.30+) also refuses when the remote-tracking branch was updated by a background fetch
        // after the local branch last saw it
        const lease = ['--force-with-lease', ...(this.repo.features.forceIfIncludes ? ['--force-if-includes'] : [])];
        const force = op.force ? (mode === 'force' ? ['--force'] : lease) : [];
        const remote = assertRemote(op.remote);
        const refspec = (b: { local: string; remote: string }) => `refs/heads/${assertRef(b.local, 'branch name')}:refs/heads/${assertRef(b.remote, 'branch name')}`;
        const steps: Step[] = [];
        const tracked = op.branches.filter((b) => b.setUpstream);
        const plain = op.branches.filter((b) => !b.setUpstream);
        const groups: [string[], typeof op.branches][] = [];
        if (tracked.length > 0) groups.push([['-u'], tracked]);
        if (plain.length > 0 || op.branches.length === 0) groups.push([[], plain]);
        groups.forEach(([flags, branches], i) => {
          const tags = op.tags && i === groups.length - 1 ? ['--tags'] : [];
          if (branches.length === 0 && tags.length === 0) return;
          steps.push(net(['push', '--progress', ...flags, ...force, ...tags, '--end-of-options', remote, ...branches.map(refspec)], `Pushing to ${remote}`));
        });
        if (steps.length === 0) throw new GitError('invalid', 'Nothing to push');
        return steps;
      }

      case 'stash/push': {
        const args = ['stash', 'push'];
        const blockers = op.stagedOnly ? [] : (op.blockers ?? []).map((p) => this.repo.relPath(p));
        // --include-untracked leaves ignored files in place, so with an ignored file in the way the stash would save nothing
        // and the operation would fail again. Stash just the files in the way instead, with --all to take the ignored ones
        const onlyBlockers = (await this.ignoredPaths(blockers)).length > 0;
        if (op.stagedOnly) {
          if (!this.repo.features.stashStaged) throw new GitError('invalid', 'git 2.35 or later is required for --staged');
          args.push('--staged');
        } else {
          if (op.keepIndex) args.push('--keep-index');
          if (onlyBlockers) args.push('--all');
          else if (op.includeUntracked) args.push('--include-untracked');
        }
        if (op.message) args.push('-m', op.message);
        if (onlyBlockers) return [w([...args, '--', ...blockers])];
        // Without a pathspec, stash removes the untracked files it saved with "git clean -- :/", which literal pathspecs
        // turn into a path that matches nothing: the files were saved but left in place, still in the way
        return [w(args, { env: { GIT_LITERAL_PATHSPECS: '0' } })];
      }

      case 'stash/apply': {
        const args = ['stash', op.drop ? 'pop' : 'apply'];
        if (op.restoreIndex) args.push('--index');
        args.push(`stash@{${Math.trunc(op.index)}}`);
        return [w(args)];
      }

      case 'stash/drop':
        return [w(['stash', 'drop', `stash@{${Math.trunc(op.index)}}`])];

      case 'stash/branch':
        return [w(['stash', 'branch', assertRef(op.name, 'branch name'), `stash@{${Math.trunc(op.index)}}`])];

      case 'tag/create': {
        const name = assertRef(op.name, 'tag name');
        const steps: Step[] = [
          op.message
            ? w(['tag', '-a', '-F', '-', '--end-of-options', name, assertSha(op.sha)], { stdin: op.message })
            : w(['tag', '--end-of-options', name, assertSha(op.sha)]),
        ];
        if (op.pushTo) steps.push(net(['push', '--progress', '--end-of-options', assertRemote(op.pushTo), `refs/tags/${name}`], `Pushing tag ${name}`));
        return steps;
      }

      case 'tag/delete': {
        const name = assertRef(op.name, 'tag name');
        const steps: Step[] = [w(['tag', '-d', '--end-of-options', name])];
        if (op.remote) steps.push(net(['push', '--progress', '--delete', '--end-of-options', assertRemote(op.remote), `refs/tags/${name}`], `Deleting tag ${name}`));
        return steps;
      }

      case 'tag/push':
        return [net(['push', '--progress', '--end-of-options', assertRemote(op.remote), `refs/tags/${assertRef(op.name, 'tag name')}`], `Pushing tag ${op.name}`)];

      case 'discard': {
        const steps: Step[] = [];
        const tracked = op.paths.map((p) => this.repo.relPath(p));
        if (tracked.length > 0) {
          steps.push(w(['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { stdin: Buffer.from(tracked.join('\0') + '\0') }));
        }
        const untracked = op.untracked.map((p) => this.repo.resolvePath(p));
        if (untracked.length > 0) {
          steps.push({
            type: 'fn',
            describe: `(move ${untracked.length} untracked file(s) to the trash)`,
            run: () => this.repo.env.trash(untracked),
          });
        }
        return steps;
      }

      case 'conflict/resolve': {
        const seq = this.repo.snapshot.readSequence();
        // During a rebase, ours is the base being rebased onto and theirs is the commit being reapplied, the opposite of a merge
        const rebasing = seq?.kind === 'rebase';
        const useOurs = (op.side === 'current') !== rebasing;
        const status = await this.repo.status.getParsed();
        const steps: Step[] = [];
        const checkout: string[] = [];
        const remove: string[] = [];
        for (const p of op.paths) {
          const rel = this.repo.relPath(p);
          const c = status.conflicted.find((f) => f.path === rel)?.conflict ?? 'UU';
          // The chosen side has no file: it deleted the file (DU, UD, DD: ours, theirs, both), or only the other side
          // added it (UA, AU: e.g. each side renamed the file differently). git checkout --ours / --theirs fails there, so use git rm
          const missingOnChosenSide = c === 'DD' || c === (useOurs ? 'DU' : 'UD') || c === (useOurs ? 'UA' : 'AU');
          (missingOnChosenSide ? remove : checkout).push(rel);
        }
        if (checkout.length > 0) {
          steps.push(w(['checkout', useOurs ? '--ours' : '--theirs', '--', ...checkout]));
          steps.push(w(['add', '--', ...checkout]));
        }
        if (remove.length > 0) steps.push(w(['rm', '-q', '--', ...remove]));
        return steps;
      }

      case 'conflict/mark': {
        const rels = op.paths.map((p) => this.repo.relPath(p));
        return op.resolved ? [w(['add', '--', ...rels])] : [w(['checkout', '-m', '--', ...rels])];
      }

      case 'file/restore':
        return [w(['restore', `--source=${assertSha(op.sha)}`, '--staged', '--worktree', '--', this.repo.relPath(op.path)])];

      case 'gitignore/add': {
        const pattern = op.pattern.replace(/[\r\n]/g, '');
        if (!pattern) throw new GitError('invalid', 'Empty pattern');
        const file = path.join(this.repo.root, '.gitignore');
        return [
          {
            type: 'fn',
            describe: `(append "${pattern}" to .gitignore)`,
            run: async () => {
              let current = '';
              try {
                current = await readFile(file, 'utf8');
              } catch {
                /* New file */
              }
              const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
              await appendFile(file, `${prefix}${pattern}\n`, 'utf8');
            },
          },
        ];
      }

      case 'remote/add':
        return [w(['remote', 'add', '--end-of-options', assertRemote(op.name), op.url])];

      case 'remote/edit': {
        const steps: Step[] = [];
        let name = assertRemote(op.name);
        if (op.newName && op.newName !== op.name) {
          steps.push(w(['remote', 'rename', '--end-of-options', name, assertRemote(op.newName)]));
          name = op.newName;
        }
        steps.push(w(['remote', 'set-url', '--end-of-options', name, op.url]));
        return steps;
      }

      case 'remote/remove':
        return [w(['remote', 'remove', '--end-of-options', assertRemote(op.name)])];

      case 'config/user': {
        const set = (key: string, value: string) =>
          value ? w(['config', '--local', key, value]) : w(['config', '--local', '--unset', key], { okExitCodes: [5] });
        return [set('user.name', op.name), set('user.email', op.email)];
      }

      case 'rebase/interactive':
        return this.repo.rebase.plan(op.base, op.todo);

      case 'sequence/control':
        return await this.planSequenceControl(op.action, op.message);
    }
  }

  private async planSequenceControl(action: 'continue' | 'skip' | 'abort', message?: string): Promise<Step[]> {
    const seq = this.repo.snapshot.readSequence();
    if (!seq) throw new GitError('invalid', 'No operation is in progress');
    switch (seq.kind) {
      case 'merge':
        if (action === 'abort') return [w(['merge', '--abort'])];
        if (action === 'skip') throw new GitError('invalid', 'A merge cannot be skipped');
        return message?.trim() ? [w(['commit', '-F', '-'], { stdin: message })] : [w(['commit', '--no-edit'])];
      case 'rebase':
        // Skipping goes on with the rest of the todo too, which may reword or squash
        return [w([...this.repo.rebase.configArgs(), 'rebase', `--${action}`], { rebaseEditor: action !== 'abort' && !!seq.interactive })];
      case 'cherry-pick':
      case 'revert': {
        const steps: Step[] = [];
        if (action === 'continue' && (await this.stoppedBeforeApplying())) steps.push(this.repeatFirstTodoStep());
        steps.push(w([seq.kind, `--${action}`]));
        return steps;
      }
    }
  }

  /**
   * A cherry-pick or revert of several commits stopped without applying the first commit of its todo (e.g. a file was
   * in the way). git --continue takes that commit as committed by hand and goes on with the next one, dropping it.
   * Told apart from a conflicted commit committed with git commit by HEAD not having moved since git stopped
   */
  private async stoppedBeforeApplying(): Promise<boolean> {
    const g = this.repo.gitDir;
    if (existsSync(path.join(g, 'CHERRY_PICK_HEAD')) || existsSync(path.join(g, 'REVERT_HEAD'))) return false;
    const safety = await readFile(path.join(g, 'sequencer', 'abort-safety'), 'utf8').catch(() => undefined);
    if (!safety?.trim()) return false;
    const head = await this.repo.runner.run(['rev-parse', '-q', '--verify', 'HEAD'], { queue: 'read', okExitCodes: [0, 1] });
    return head.stdout.toString('utf8').trim() === safety.trim();
  }

  /** Put the first commit of the sequencer todo in twice, so that git --continue, which drops one, applies the other */
  private repeatFirstTodoStep(): Step {
    const file = path.join(this.repo.gitDir, 'sequencer', 'todo');
    return {
      type: 'fn',
      describe: '(retry the commit that was not applied: repeat it at the top of .git/sequencer/todo)',
      run: async () => {
        const todo = await readFile(file, 'utf8');
        const first = firstTodoLine(todo);
        if (!first) throw new GitError('invalid', 'No commit is left to apply');
        await writeFile(file, `${first}\n${todo}`, 'utf8');
      },
    };
  }
}

function isSequenceOp(op: Operation): boolean {
  return ['merge', 'rebase', 'cherry-pick', 'revert', 'pull', 'stash/apply', 'sequence/control', 'rebase/interactive'].includes(op.kind);
}

/**
 * Operations that can end by putting an autostash back. When one of them has finished (nothing is in progress any more) and
 * the index still has conflicts, they are from that: this does not depend on the wording of git's message
 */
function mayAutostash(op: Operation): boolean {
  if (op.kind === 'sequence/control') return op.action !== 'abort';
  return (op.kind === 'merge' || op.kind === 'rebase' || op.kind === 'pull') && !!op.autostash;
}

/** git's message when the changes set aside by --autostash did not go back cleanly (it still exits with 0; messages are forced to English) */
export function autostashConflicted(output: string): boolean {
  return /Applying autostash resulted in conflicts/.test(output);
}

