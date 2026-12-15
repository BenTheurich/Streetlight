'use client';

import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { CoverageThresholds, CoverageWorkspace } from '@/lib/coverage';
import { APARTMENTS_ENABLED } from '@/lib/product-capabilities';

type HeatmapSettingsOverlayProps = {
  open: boolean;
  showApartmentMarkers: boolean;
  thresholds: CoverageThresholds;
  onClose: () => void;
  onSaved: (workspace: CoverageWorkspace) => void;
  onShowApartmentMarkersChange: (show: boolean) => void;
};

const fields: Array<{ key: keyof CoverageThresholds; label: string }> = [
  { key: 'yellowAfterDays', label: 'Yellow starts at' },
  { key: 'orangeAfterDays', label: 'Orange starts at' },
  { key: 'redAfterDays', label: 'Red starts at' },
];

// Mounting per opening gives each opening a fresh draft that later workspace updates cannot replace.
export function HeatmapSettingsOverlay({ open, ...settings }: HeatmapSettingsOverlayProps) {
  return open ? <HeatmapSettingsDialog {...settings} /> : null;
}

function HeatmapSettingsDialog({
  showApartmentMarkers,
  thresholds,
  onClose,
  onSaved,
  onShowApartmentMarkersChange,
}: Omit<HeatmapSettingsOverlayProps, 'open'>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState({
    yellowAfterDays: String(thresholds.yellowAfterDays),
    orangeAfterDays: String(thresholds.orangeAfterDays),
    redAfterDays: String(thresholds.redAfterDays),
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const submittedFromRef = useRef<HTMLElement | null>(null);

  function dismiss() {
    if (!saving) onClose();
  }

  // Closing before React removes the dialog lets the browser return focus to the control that opened it.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    firstInputRef.current?.focus();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    if (!saving) {
      submittedFromRef.current?.focus();
      return;
    }
    // Disabling the fields drops their focus; keep it in the dialog until the save settles.
    dialogRef.current?.focus();
    // Browsers force a dialog closed on repeated Escape even when cancel is prevented.
    const holdOpen = (event: KeyboardEvent) => {
      if (event.key === 'Escape') event.preventDefault();
    };
    document.addEventListener('keydown', holdOpen);
    return () => document.removeEventListener('keydown', holdOpen);
  }, [saving]);

  // The browser keeps focus out of the page behind the dialog; this only wraps Tab at its ends.
  function wrapTab(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (event.key !== 'Tab') return;
    const controls = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        'button:not(:disabled, [tabindex="-1"]), input:not(:disabled)',
      ),
    );
    const edge = event.shiftKey ? controls[0] : controls.at(-1);
    const active = document.activeElement as HTMLElement;
    if (active !== edge && controls.includes(active)) return;
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  }

  async function saveRanges(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submittedFromRef.current = document.activeElement as HTMLElement | null;
    setSaving(true);
    setError('');
    try {
      const response = await fetch('/api/coverage', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          yellowAfterDays: Number(draft.yellowAfterDays),
          orangeAfterDays: Number(draft.orangeAfterDays),
          redAfterDays: Number(draft.redAfterDays),
        }),
      });
      const result = (await response.json()) as CoverageWorkspace | { error: string };
      if (!response.ok || 'error' in result) {
        throw new Error('error' in result ? result.error : 'Could not save heatmap ranges');
      }
      onSaved(result);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save heatmap ranges');
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      aria-labelledby="heatmap-settings-title"
      aria-modal="true"
      className="heatmap-settings-overlay"
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onClose={(event) => {
        // Keep the dialog and the workspace in step if the browser closes the dialog on its own.
        const dialog = event.currentTarget;
        if (dialog.open || !dialog.isConnected) return;
        if (saving) dialog.showModal();
        else onClose();
      }}
      onKeyDown={wrapTab}
      ref={dialogRef}
      tabIndex={-1}
    >
      <button
        aria-label="Dismiss map settings"
        className="heatmap-settings-backdrop"
        onClick={dismiss}
        tabIndex={-1}
        type="button"
      />
      <div className="heatmap-settings-dialog">
        <header>
          <h2 id="heatmap-settings-title">Map settings</h2>
          <button
            aria-label="Close map settings"
            className="icon-button"
            disabled={saving}
            onClick={dismiss}
            type="button"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <form className="heatmap-settings-form" onSubmit={(event) => void saveRanges(event)}>
          <h3>Heatmap ranges</h3>
          {fields.map(({ key, label }, index) => (
            <label key={key}>
              {label}
              <span>
                <input
                  aria-describedby={error ? 'heatmap-settings-error' : undefined}
                  aria-invalid={error ? true : undefined}
                  disabled={saving}
                  inputMode="numeric"
                  max="3650"
                  min="1"
                  onChange={(event) => {
                    setError('');
                    setDraft((current) => ({ ...current, [key]: event.target.value }));
                  }}
                  ref={index === 0 ? firstInputRef : undefined}
                  required
                  step="1"
                  type="number"
                  value={draft[key]}
                />
                days since last outreach
              </span>
            </label>
          ))}
          {error && (
            <p className="coverage-range-error" id="heatmap-settings-error" role="alert">
              {error}
            </p>
          )}
          {APARTMENTS_ENABLED && (
            <section aria-labelledby="map-display-settings-title" className="map-display-settings">
              <h3 id="map-display-settings-title">Map display</h3>
              <label className="map-display-toggle">
                <span>Show apartment markers</span>
                <input
                  aria-checked={showApartmentMarkers}
                  checked={showApartmentMarkers}
                  onChange={(event) => onShowApartmentMarkersChange(event.target.checked)}
                  role="switch"
                  type="checkbox"
                />
              </label>
            </section>
          )}
          <div className="heatmap-settings-actions">
            <button className="secondary" disabled={saving} onClick={dismiss} type="button">
              Cancel
            </button>
            <button disabled={saving} type="submit">
              {saving ? 'Saving…' : 'Save ranges'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
