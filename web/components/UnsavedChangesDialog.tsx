'use client';

import { type ReactNode, useEffect, useId, useLayoutEffect, useRef } from 'react';

export function UnsavedChangesDialog({
  children,
  disabled,
  onStay,
  status,
  title,
}: {
  children: ReactNode;
  disabled: boolean;
  onStay: () => void;
  status?: ReactNode;
  title: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  // Closing before React removes the dialog lets the browser return focus to the control that opened it.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  // Browsers force a dialog closed on repeated Escape even when cancel is prevented, so stop the key
  // itself while a save is running.
  useEffect(() => {
    if (!disabled) return;
    const holdOpen = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
    };
    document.addEventListener('keydown', holdOpen);
    return () => document.removeEventListener('keydown', holdOpen);
  }, [disabled]);

  return (
    <dialog
      aria-labelledby={titleId}
      aria-modal="true"
      className="unsaved-changes-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!disabled) onStay();
      }}
      onClose={(event) => {
        // Keep the prompt and the workspace in step if the browser closes the dialog on its own.
        const dialog = event.currentTarget;
        if (dialog.open || !dialog.isConnected) return;
        if (disabled) dialog.showModal();
        else onStay();
      }}
      ref={dialogRef}
      role="alertdialog"
    >
      <h2 id={titleId}>{title}</h2>
      {status && <div style={{ marginTop: '1rem' }}>{status}</div>}
      <div className="unsaved-changes-actions">{children}</div>
    </dialog>
  );
}
