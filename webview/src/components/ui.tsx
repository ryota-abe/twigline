import { useCallback, useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import type { Rich } from '../i18n';
import { cx } from '../util/format';

/** Icon from @vscode/codicons */
export function Icon({ name, className, title, spin }: { name: string; className?: string; title?: string; spin?: boolean }) {
  return <i className={cx('codicon', `codicon-${name}`, spin && 'codicon-modifier-spin', className)} title={title} aria-hidden={title ? undefined : true} />;
}

export function Button({
  primary,
  danger,
  small,
  icon,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean; danger?: boolean; small?: boolean; icon?: string }) {
  return (
    <button type="button" className={cx('btn', primary && 'primary', danger && 'danger', small && 'small', className)} {...rest}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

/** A file path as its name (the part you look for) and its folder (quiet) */
export function PathLabel({ path }: { path: string }) {
  const i = path.lastIndexOf('/');
  return (
    <span className="path" title={path}>
      <span className="path-name">{path.slice(i + 1)}</span>
      {i >= 0 && <span className="path-dir">{path.slice(0, i)}</span>}
    </span>
  );
}

export function IconButton({ icon, title, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; title: string }) {
  return (
    <button type="button" className={cx('icon-btn', className)} title={title} aria-label={title} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

/**
 * A button that opens a small popup. Used to tuck away rarely used settings.
 * Closes when pressing outside the popup or Esc (opening a select inside does not count as the mouse leaving)
 */
export function MenuButton({
  icon,
  title,
  label,
  dot,
  align = 'left',
  direction = 'up',
  menu,
  caret,
  children,
}: {
  icon: string;
  title: string;
  /** Short text shown beside the icon (such as the current filter) */
  label?: string;
  /** A dot showing that some item differs from the default */
  dot?: boolean;
  align?: 'left' | 'right';
  direction?: 'up' | 'down';
  /** Contents are a list of MenuItem. On open, focus moves to the first item; ↑ ↓ Home End move between items */
  menu?: boolean;
  /** Show ▾ after the label, so a button that looks like text (such as the branch name) is seen to open a menu */
  caret?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    if (menu) buttonRef.current?.focus();
  }, [menu]);
  useEffect(() => {
    if (!open) return;
    if (menu) popupRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus();
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, menu, close]);
  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = [...(popupRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else return;
    e.preventDefault();
    items[next]?.focus();
  };
  return (
    <span className="menu-anchor" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className={cx('icon-btn', 'menu-btn', open && 'on')}
        title={title}
        aria-label={title}
        aria-haspopup={menu ? 'menu' : 'true'}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name={icon} />
        {label && <span className="menu-btn-label">{label}</span>}
        {caret && <Icon name="chevron-down" className="menu-btn-caret" />}
        {dot && <span className="dot" />}
      </button>
      {open && (
        <div
          ref={popupRef}
          className={cx('popup', menu && 'menu', align === 'right' && 'right', direction === 'down' && 'down')}
          role={menu ? 'menu' : 'dialog'}
          aria-label={title}
          onKeyDown={menu ? onMenuKey : undefined}
        >
          {children(close)}
        </div>
      )}
    </span>
  );
}

/** Item of a MenuButton (menu) */
export function MenuItem({
  label,
  hint,
  disabled,
  checked,
  onSelect,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  /** An item that turns a setting on or off, or one of a set of choices: a check mark when on (room is kept for it when off) */
  checked?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      className="popup-item menu-item"
      disabled={disabled}
      onClick={onSelect}
    >
      {checked !== undefined && <Icon name="check" className={cx('menu-check', !checked && 'off')} />}
      <span className="ellipsis">{label}</span>
      {hint && <span className="menu-hint">{hint}</span>}
    </button>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled,
  title,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <label className={cx('check', disabled && 'disabled')} title={title}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} data-vscode-context='{"preventDefaultContextMenuItems":false}' />
      <span>{label}</span>
    </label>
  );
}

export function Select<T extends string>({
  value,
  onChange,
  options,
  title,
  className,
  disabled,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  title?: string;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <select className={cx('select', className)} value={value} title={title} aria-label={title} disabled={disabled} onChange={(e) => onChange(e.target.value as T)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Handle that changes a split position. Moves left/right when direction is row, up/down when column */
export function Splitter({
  direction,
  value,
  onChange,
  min,
  max,
  invert,
}: {
  direction: 'row' | 'column';
  value: number;
  onChange: (v: number) => void;
  min: number;
  max: number;
  /** When the handle is before the target (above / left), resize in the direction opposite to the movement */
  invert?: boolean;
}) {
  const start = useRef<{ pos: number; value: number } | null>(null);
  const onMove = useCallback(
    (e: PointerEvent) => {
      if (!start.current) return;
      const pos = direction === 'row' ? e.clientX : e.clientY;
      const delta = (pos - start.current.pos) * (invert ? -1 : 1);
      onChange(Math.min(max, Math.max(min, start.current.value + delta)));
    },
    [direction, invert, max, min, onChange],
  );
  const onUp = useCallback(() => {
    start.current = null;
    document.body.classList.remove('resizing-row', 'resizing-column');
  }, []);
  useEffect(() => {
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [onMove, onUp]);
  return (
    <div
      className={cx('splitter', direction)}
      role="separator"
      aria-orientation={direction === 'row' ? 'vertical' : 'horizontal'}
      onPointerDown={(e) => {
        e.preventDefault();
        start.current = { pos: direction === 'row' ? e.clientX : e.clientY, value };
        document.body.classList.add(direction === 'row' ? 'resizing-row' : 'resizing-column');
      }}
    />
  );
}

export function Spinner({ small }: { small?: boolean }) {
  return <Icon name="loading" spin className={cx('spinner', small && 'small')} />;
}

export function Empty({ children, icon }: { children: ReactNode; icon?: string }) {
  return (
    <div className="empty">
      {icon && <Icon name={icon} />}
      <div>{children}</div>
    </div>
  );
}

/** Value of the data-vscode-context attribute */
export function vsContext(section: string, data: Record<string, unknown>): string {
  return JSON.stringify({ webviewSection: section, preventDefaultContextMenuItems: true, ...data });
}

/** Text from tRich: the marked names (branches, paths) are set apart from the fixed text, each one on its own */
export function RichText({ text }: { text: Rich }) {
  return (
    <>
      {text.map((part, i) =>
        typeof part === 'string' ? (
          part
        ) : (
          <span key={i} className="marks">
            {part.mark.map((value, j) => (
              <span key={j}>
                {j > 0 && <span className="mark-sep">, </span>}
                <span className="mark">{value}</span>
              </span>
            ))}
          </span>
        ),
      )}
    </>
  );
}
