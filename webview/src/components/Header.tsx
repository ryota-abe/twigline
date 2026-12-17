import type { ViewKind } from '../../../shared/protocol';
import { handleCommand } from '../commands';
import { t } from '../i18n';
import { openDialog, setView, uncommittedCount } from '../store/actions';
import { showCompareTab, useCompare } from '../store/compare';
import { useStore } from '../store/store';
import { cx, shortSha } from '../util/format';
import { HistoryFilter } from './History';
import { PrChip, prOf } from './PullRequest';
import { Icon, MenuButton, MenuItem, Spinner } from './ui';

// One row across the top of the panel (full width): the "Uncommitted Changes | History | Compare" tabs, history search and filter, the running operation,
// the current branch (pressing it opens actions for the current branch; with its PR mark if there is one), and actions for the whole repository (...).
// The search and filter, and the branch with the actions on the right, are each one group that wraps as a whole.
// Actions for the whole panel are not put in the editor title bar (they would sit beside VS Code's own buttons at a different level).

export function Header() {
  const view = useStore((s) => s.view);
  const count = useStore(uncommittedCount);
  // The branch being compared, or the one the tab will show again when pressed
  const sel = useCompare((s) => s.sel?.target);
  const last = useStore((s) => s.ui.compareLast?.target);
  const compareRef = sel ?? last;
  return (
    <div className="header">
      <div className="tabs" role="tablist">
        <Tab view="fileStatus" current={view} icon="diff-multiple" label={t('tab.uncommitted')} count={count} />
        <Tab view="history" current={view} icon="history" label={t('tab.history')} />
        <Tab view="compare" current={view} icon="git-compare" label={t('tab.compare')} refName={compareRef} />
      </div>
      {/* Each group wraps as a whole, so a narrow panel moves a whole group to the next line instead of single buttons */}
      {view === 'history' && (
        <div className="header-filter">
          <HistoryFilter />
        </div>
      )}
      {/* Kept on the right even when it wraps to its own line */}
      <div className="header-right">
        <Busy />
        <HeadStatus />
        <PanelMenu />
      </div>
    </div>
  );
}

interface MenuEntry {
  command: string;
  label: () => string;
  key?: { other: string; mac: string };
  /** Needs a checked-out branch (not usable in a detached HEAD) */
  needsBranch?: boolean;
}

// Menus are split by the scope they work on. Actions on the working tree (stash, discard) are inside the "Uncommitted Changes" tab.
// Every item runs the same command as twigline.panel.* in the Command Palette.

/** Menu on the current branch name: actions that work on the current branch */
const HEAD_MENU: MenuEntry[][] = [
  [
    { command: 'twigline.panel.pull', label: () => t('menu.pull'), needsBranch: true },
    { command: 'twigline.panel.push', label: () => t('menu.push'), needsBranch: true },
  ],
  [
    { command: 'twigline.panel.merge', label: () => t('menu.merge') },
    { command: 'twigline.panel.rebase', label: () => t('menu.rebase') },
  ],
];

/** "...": actions that work on the whole repository */
const PANEL_MENU: MenuEntry[][] = [
  [
    { command: 'twigline.panel.fetch', label: () => t('menu.fetch') },
    { command: 'twigline.panel.pushBranches', label: () => t('menu.pushBranches') },
    { command: 'twigline.panel.deleteRemoteBranches', label: () => t('menu.deleteRemoteBranches') },
  ],
  [
    { command: 'twigline.panel.branch', label: () => t('menu.branch') },
    { command: 'twigline.panel.tag', label: () => t('menu.tag') },
  ],
  [
    { command: 'twigline.refresh', label: () => t('menu.refresh'), key: { other: 'Ctrl+Shift+R', mac: '⇧⌘R' } },
    { command: 'twigline.panel.openTerminal', label: () => t('menu.openTerminal') },
    { command: 'twigline.panel.settings', label: () => t('menu.settings') },
    { command: 'twigline.panel.issueLinks', label: () => t('menu.issueLinks') },
  ],
];

function CommandMenuItems({ groups, close }: { groups: MenuEntry[][]; close: () => void }) {
  const mac = useStore((s) => s.init?.platform === 'darwin');
  const detached = useStore((s) => !s.snapshot?.head.branch);
  return groups.map((group, i) => (
    <div key={i} className="menu-group">
      {i > 0 && <div className="popup-sep" role="separator" />}
      {group.map((item) => (
        <MenuItem
          key={item.command}
          label={item.label()}
          hint={item.key && (mac ? item.key.mac : item.key.other)}
          disabled={item.needsBranch && detached}
          onSelect={() => {
            close();
            void handleCommand(item.command, {});
          }}
        />
      ))}
    </div>
  ));
}

function PanelMenu() {
  return (
    <MenuButton icon="ellipsis" title={t('menu.title')} align="right" direction="down" menu>
      {(close) => <CommandMenuItems groups={PANEL_MENU} close={close} />}
    </MenuButton>
  );
}

/** Tabs that switch the whole screen. They are a level above search and filter, so icon, weight and a divider make that clear */
function Tab({
  view,
  current,
  icon,
  label,
  count,
  refName,
}: {
  view: ViewKind;
  current: ViewKind;
  icon: string;
  label: string;
  count?: number;
  /** Branch shown after the label (the branch being compared on the Compare tab) */
  refName?: string;
}) {
  const on = view === current;
  return (
    <button type="button" role="tab" aria-selected={on} className={cx('tab', on && 'on')} onClick={() => (view === 'compare' ? showCompareTab() : setView(view))}>
      <Icon name={icon} />
      {/* data-label lets the CSS reserve the width of the bold (selected) label, so switching tabs does not move them */}
      <span className="tab-label" data-label={label}>
        {label}
      </span>
      {refName && (
        <span className="tab-ref" title={refName}>
          {refName}
        </span>
      )}
      {!!count && (
        <span className="count" title={t('tab.changedFiles', String(count))}>
          {count}
        </span>
      )}
    </button>
  );
}

function Busy() {
  const top = useStore((s) => s.busy[s.busy.length - 1]);
  if (!top) return null;
  return (
    <span className="busy" title={top.message ?? top.title}>
      <Spinner small />
      <span className="busy-text">
        {top.title}
        {top.message ? ` — ${top.message}` : ''}
      </span>
    </span>
  );
}

/**
 * The current branch with ahead / behind. Pressing the name opens actions for the current branch; pressing the counts opens the push / pull dialog.
 * If the branch has a PR, its mark (pressing it opens the browser) is shown after the name
 */
function HeadStatus() {
  const head = useStore((s) => s.snapshot?.head);
  const headRef = useStore((s) => s.snapshot?.refs.find((r) => r.kind === 'head' && r.isHead));
  const pr = useStore((s) => (headRef ? prOf(s.pullRequests, headRef) : undefined));
  if (!head) return null;
  const name = head.branch ?? (head.sha ? shortSha(head.sha) : t('detachedHead'));
  return (
    <span className="head-status">
      <MenuButton
        icon={head.branch ? 'git-branch' : 'git-commit'}
        label={name}
        title={head.upstream ? `${t('head.menu')}\n${t('side.tracking', head.upstream)}` : t('head.menu')}
        align="right"
        direction="down"
        menu
        caret
      >
        {(close) => <CommandMenuItems groups={HEAD_MENU} close={close} />}
      </MenuButton>
      {pr && headRef && <PrChip pr={pr} refName={headRef.fullName} />}
      {/* Buttons with an outline, so they do not look like the count badges (the number on a tab is a count of files, not a button) */}
      {(head.behind > 0 || head.ahead > 0) && (
        <span className="sync-group">
          {head.behind > 0 && (
            <button type="button" className="sync" onClick={() => openDialog('pull')} title={t('head.behind', String(head.behind))}>
              ↓{head.behind}
            </button>
          )}
          {head.ahead > 0 && (
            <button type="button" className="sync" onClick={() => openDialog('push')} title={t('head.ahead', String(head.ahead))}>
              ↑{head.ahead}
            </button>
          )}
        </span>
      )}
    </span>
  );
}
