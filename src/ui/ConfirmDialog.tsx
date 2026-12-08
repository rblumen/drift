import { useRef } from 'react';
import { btnGhost, btnDanger, btnPrimary } from './buttons';
import { Modal } from './Modal';

interface Props {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive styling (red) for the confirm button. Both current call sites (Reset, Remove account) use this. */
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

// Reusable styled replacement for window.confirm() (issue #151), built on the
// shared Modal shell (#344): role="alertdialog", aria-modal, labelled title,
// Tab trapped, focus restored to the trigger on close. Initial focus goes to
// Cancel (the safer default); Escape and backdrop click cancel.
export function ConfirmDialog({
  open, title, message,
  confirmLabel = 'Confirm', cancelLabel = 'Cancel',
  destructive = false,
  onConfirm, onCancel,
}: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  if (!open) return null;

  return (
    <Modal
      role="alertdialog"
      titleId="confirm-dialog-title"
      title={title}
      onClose={onCancel}
      initialFocus={cancelRef}
      cardClassName="max-w-sm overflow-hidden"
      actions={
        <>
          <button
            ref={cancelRef}
            onClick={onCancel}
            className={btnGhost}
          >
            {cancelLabel}
          </button>
          <button
            onClick={onConfirm}
            className={destructive ? btnDanger : btnPrimary}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p>{message}</p>
    </Modal>
  );
}
