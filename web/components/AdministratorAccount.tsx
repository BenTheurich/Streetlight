'use client';

import { type FocusEvent, useRef } from 'react';

export function AdministratorAccount({
  email,
  pendingPilotRequests = null,
}: {
  email: string;
  pendingPilotRequests?: number | null;
}) {
  const menuRef = useRef<HTMLElement>(null);

  // A null target means the page or a non-focusable area was pressed; the native popover handles that.
  function closeWhenFocusLeaves(event: FocusEvent<HTMLDivElement>) {
    if (!event.relatedTarget || event.currentTarget.contains(event.relatedTarget)) return;
    if (menuRef.current?.matches(':popover-open')) menuRef.current.hidePopover();
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: observes focus leaving the native controls inside.
    <div className="administrator-account" onBlur={closeWhenFocusLeaves}>
      <button
        aria-label={`Administrator menu for ${email}`}
        className="administrator-account-trigger"
        popoverTarget="administrator-account-menu"
        type="button"
      >
        <span aria-hidden="true" className="administrator-avatar">
          {email.slice(0, 2).toUpperCase()}
        </span>
        <span className="administrator-email" title={email}>
          {email}
        </span>
        <svg aria-hidden="true" className="administrator-account-chevron" viewBox="0 0 16 16">
          <path
            d="m4 6 4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
        </svg>
      </button>
      <nav
        aria-label="Administrator account"
        className="administrator-account-menu"
        id="administrator-account-menu"
        popover="auto"
        ref={menuRef}
      >
        <span>Signed in as</span>
        <strong>{email}</strong>
        <a href="/account">Account</a>
        {pendingPilotRequests !== null && (
          <>
            <a href="/pilot-requests">
              Access requests{' '}
              {pendingPilotRequests > 0 && (
                <span className="administrator-account-badge">{pendingPilotRequests}</span>
              )}
            </a>
            <a href="/church-accounts">Church accounts</a>
          </>
        )}
        <a href="/logout">Sign out</a>
      </nav>
    </div>
  );
}
