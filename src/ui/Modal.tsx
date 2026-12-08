// One modal shell for every dialog (#344): the scrim, the centred card, and
// the focus contract that `aria-modal` promises.
//
// Focus contract (useModalFocus, also used by HowItWorksDrawer):
//   - on open, focus moves into the dialog (an explicit initial element, or
//     the first focusable one);
//   - Tab / Shift+Tab cycle inside the dialog and wrap at the ends;
//   - Escape calls onEscape when one is given (dialogs that need an answer
//     omit it);
//   - on close, focus returns to the element that was focused before open.
//
// Tab is moved explicitly rather than left to the browser at the edges only:
// that keeps the order identical in jsdom (which doesn't simulate native tab
// order) and in browsers. Radio groups count as one stop, as natively.

import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** The dialog's tab stops in DOM order. A radio group is one stop: its checked
 *  radio, or its first radio when none is checked. */
export function tabStops(container: HTMLElement): HTMLElement[] {
  const all = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)];
  return all.filter(el => {
    if (!(el instanceof HTMLInputElement) || el.type !== 'radio' || !el.name) return true;
    const group = all.filter(
      (o): o is HTMLInputElement => o instanceof HTMLInputElement && o.type === 'radio' && o.name === el.name,
    );
    const checked = group.find(r => r.checked);
    return checked ? el === checked : el === group[0];
  });
}

interface FocusOptions {
  /** Called on Escape. Omit for dialogs that need an answer. */
  onEscape?: () => void;
  /** Element to focus on open; defaults to the first tab stop. */
  initialFocus?: RefObject<HTMLElement | null>;
}

/** Focus-in, Tab trap, Escape and focus-restore for a modal container while
 *  `active` is true. */
export function useModalFocus(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  { onEscape, initialFocus }: FocusOptions = {},
): void {
  // Latest callbacks without re-running the effect (which would move focus
  // back to the initial element on every render).
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  const initialRef = useRef(initialFocus);
  initialRef.current = initialFocus;

  useEffect(() => {
    if (!active) return;
    const opener = document.activeElement as HTMLElement | null;
    const container = ref.current;
    const first = initialRef.current?.current ?? (container ? tabStops(container)[0] : undefined);
    (first ?? container)?.focus();

    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (!escapeRef.current) return;
        e.preventDefault();
        escapeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const box = ref.current;
      if (!box) return;
      const stops = tabStops(box);
      e.preventDefault();
      if (stops.length === 0) return;
      const at = stops.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? (at <= 0 ? stops.length - 1 : at - 1)
        : (at === -1 || at === stops.length - 1 ? 0 : at + 1);
      stops[next].focus();
    }

    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      opener?.focus?.();
    };
  }, [active, ref]);
}

interface ModalProps {
  /** `alertdialog` for a single decision (every current use), else `dialog`. */
  role?: 'dialog' | 'alertdialog';
  /** id of the title element (rendered by the shell). */
  titleId: string;
  title: ReactNode;
  /** id for the body wrapper, set as aria-describedby when given. */
  descriptionId?: string;
  /** Escape and backdrop click. Omit for dialogs that need an answer. */
  onClose?: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  /** Width and overflow classes for the card. */
  cardClassName?: string;
  actions: ReactNode;
  children: ReactNode;
}

/** Scrim + centred card + focus contract. Mount it only while open. */
export function Modal({
  role = 'dialog', titleId, title, descriptionId, onClose, initialFocus,
  cardClassName = 'max-w-md', actions, children,
}: ModalProps) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref, true, { onEscape: onClose, initialFocus });
  return (
    <>
      <div aria-hidden="true" onClick={onClose} className="fixed inset-0 z-40 bg-[rgba(17,22,29,0.34)]" />
      <div className="fixed inset-0 z-50 flex items-center justify-center px-4" onClick={onClose}>
        <div
          ref={ref}
          role={role}
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          onClick={e => e.stopPropagation()}
          className={`w-full ${cardClassName} bg-white rounded-[14px] shadow-[0_16px_40px_-16px_rgba(8,40,85,0.25)]`}
        >
          <div className="px-5 pt-[18px] pb-1.5">
            <h2 id={titleId} className="font-semibold text-[15px] tracking-[-0.01em] text-brand-ink">
              {title}
            </h2>
            <div id={descriptionId} className="text-[13px] text-muted-1 leading-[1.55] mt-1.5">{children}</div>
          </div>
          <div className="flex flex-wrap justify-end gap-2 px-5 pb-4 pt-3.5">{actions}</div>
        </div>
      </div>
    </>
  );
}
