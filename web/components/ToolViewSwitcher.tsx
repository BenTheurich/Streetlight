'use client';

import { createContext, type RefObject, useContext } from 'react';

// Each view renders its own switcher, so the workspace moves focus to the next one when this is true.
export const FollowViewFocusContext = createContext<RefObject<boolean> | null>(null);

export const packetToolViews = [
  { value: 'generate', label: 'Generate' },
  { value: 'reconcile', label: 'Reconcile' },
];

export const setupToolViews = [
  { value: 'territory', label: 'Region' },
  { value: 'printouts', label: 'Printouts' },
];

export function ToolViewSwitcher({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  options: ReadonlyArray<{ label: string; value: string }>;
  value: string;
}) {
  const followFocus = useContext(FollowViewFocusContext);

  return (
    <nav aria-label={label} className="tool-view-switcher">
      {options.map((option) => (
        <button
          aria-pressed={option.value === value}
          className={option.value === value ? 'active' : ''}
          key={option.value}
          onClick={(event) => {
            // Keyboard and assistive-technology activation reports no pointer clicks.
            if (followFocus && option.value !== value) followFocus.current = event.detail === 0;
            onChange(option.value);
          }}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </nav>
  );
}
