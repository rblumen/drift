// The signed-in account menu (M4 follow-up, #272): a person button that opens a
// small menu with the signed-in email, "Profile & security", and "Sign out".
// Renders nothing for guests (and while a stored session is still loading).
//
// Two placements: 'rail' (desktop rail footer, full width with the email, opens
// upward) and 'header' (mobile top bar, icon only, opens downward).
//
// A household switcher (M5b) is expected to slot in above "Profile & security";
// keep the menu a plain list of items so that stays a small change.
//
// WAI-ARIA menu button: aria-haspopup/aria-expanded on the button; role="menu"
// with menuitems; ArrowUp/Down/Home/End move focus; Escape closes and returns
// focus to the button; Tab or a click outside closes.

import { useEffect, useId, useRef, useState } from 'react';
import { useSession } from '../../sync/session';
import { navigate } from '../../routes';
import { IconChevronDown, IconUser } from '../icons';
import { SignOutDialog } from './SignOutDialog';

interface Props {
  placement: 'rail' | 'header';
  /** Opens the Drift alerts settings. The item shows only when given (alerts are available). */
  onAlerts?: () => void;
}

export function AccountMenu({ placement, onAlerts }: Props) {
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    wrapRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  if (session.status !== 'signedIn') return null;
  const email = session.email ?? 'Your account';

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    // In the order shown, whichever items are present.
    const items = [...(wrapRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (e.key === 'ArrowDown') next = (i + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (i - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Escape') { e.preventDefault(); close(true); return; }
    else if (e.key === 'Tab') { close(false); return; }
    else return;
    e.preventDefault();
    items[next]?.focus();
  };

  const rail = placement === 'rail';
  const itemCls =
    'w-full text-left px-3 py-3 md:py-2 text-[13px] text-ink rounded-md hover:bg-tint focus:bg-tint focus:outline-none';

  return (
    <div ref={wrapRef} className={rail ? 'relative' : 'relative flex-none'}>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={rail ? undefined : 'Account menu'}
        title={rail ? undefined : email}
        onClick={() => setOpen(o => !o)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true); }
        }}
        className={
          rail
            ? 'w-full flex items-center gap-2 text-left text-[12px] text-muted-1 bg-white border border-line rounded-[7px] px-2.5 py-1.5 hover:border-muted-2 hover:text-ink transition-colors'
            : 'tap inline-flex items-center justify-center w-10 h-10 text-brand bg-white border border-line rounded-md hover:border-muted-2 transition-colors'
        }
      >
        <IconUser size={rail ? 13 : 14} className="flex-none" />
        {rail && (
          <>
            <span className="min-w-0 flex-1 truncate" title={email}>{email}</span>
            <IconChevronDown size={11} className={`flex-none transition-transform ${open ? '' : 'rotate-180'}`} />
          </>
        )}
      </button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Account"
          onKeyDown={onMenuKey}
          className={`absolute z-30 w-60 max-w-[calc(100vw-2rem)] bg-white border border-line rounded-lg shadow-[0_12px_32px_-12px_rgba(8,40,85,0.25)] p-1.5 ${
            rail ? 'bottom-full left-0 mb-1.5' : 'top-full right-0 mt-1.5'
          }`}
        >
          <div className="px-3 pt-1.5 pb-2 border-b border-line-2 mb-1">
            <div className="font-mono text-[9.5px] tracking-[.14em] uppercase text-faint">Signed in as</div>
            <div className="text-[13px] text-ink break-all mt-0.5">{email}</div>
          </div>
          {onAlerts && (
            <button
              role="menuitem"
              type="button"
              tabIndex={-1}
              className={itemCls}
              onClick={() => { setOpen(false); onAlerts(); }}
            >
              Drift alerts
            </button>
          )}
          <button
            role="menuitem"
            type="button"
            tabIndex={-1}
            className={itemCls}
            onClick={() => { setOpen(false); navigate('profile'); }}
          >
            Profile &amp; security
          </button>
          <button
            role="menuitem"
            type="button"
            tabIndex={-1}
            className={itemCls}
            onClick={() => { setOpen(false); setSignOutOpen(true); }}
          >
            Sign out
          </button>
        </div>
      )}

      <SignOutDialog open={signOutOpen} onClose={() => { setSignOutOpen(false); buttonRef.current?.focus(); }} />
    </div>
  );
}
