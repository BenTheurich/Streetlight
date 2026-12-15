// Flip to true, then rebuild and deploy, to open the full public website.
export const PUBLIC_RELEASE_ENABLED = false;

const ACCESS_INVITATION =
  'Tell us a little about your church. We’ll review your request and email you an invitation if approved.';

export const PUBLIC_ACCESS_DESCRIPTION = PUBLIC_RELEASE_ENABLED
  ? `${ACCESS_INVITATION} You can then begin with a 90-day full-product free trial. No credit card required.`
  : ACCESS_INVITATION;

export const PUBLIC_NAVIGATION = [
  { href: '/', label: 'Home', id: 'home' },
  { href: '/how-it-works', label: 'How it works', id: 'how' },
  ...(PUBLIC_RELEASE_ENABLED
    ? ([
        { href: '/why-streetlight', label: 'Why Streetlight', id: 'why' },
        { href: '/pricing', label: 'Pricing', id: 'pricing' },
      ] as const)
    : []),
] as const;
