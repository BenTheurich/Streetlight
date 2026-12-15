import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserModules } from '../test/browser-modules.mjs';

// Focus order, light dismissal, and native dialogs only exist in a browser, so these tests mount the
// production components in Chromium with the installed React runtime and no server.
const components = [
  'AdministratorAccount',
  'ChurchAccount',
  'ChurchOnboarding',
  'HeatmapSettingsOverlay',
  'MapLayersControl',
  'PrintoutSettings',
  'TerritoryEditor',
];
const modules = browserModules(
  ['react', 'react-dom/client', ...components.map((name) => `@/components/${name}`)],
  {
    'next/image': `exports.default = (props) => window.fixtureRequire('react').createElement('img', props);`,
    './StreetlightSelect': `exports.StreetlightSelect = () => null;`,
    './OpenTerritoryMap': `exports.OpenTerritoryMap = () => null;`,
  },
);
const script = `${modules}
  window.component = (name) => window.fixtureRequire('@/components/' + name)[name];
  window.mount = (element) =>
    window.fixtureRequire('react-dom/client').createRoot(document.querySelector('#root')).render(element);
`;
const styles = [
  'globals.css',
  'workspace.css',
  'administrator-page.css',
  'account/account.css',
  'pilot-requests/pilot-requests.css',
]
  .map((file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/^@import[^\n]+\n/gm, '');

let browser;
test.before(async () => {
  browser = await chromium.launch({ headless: true });
});
test.after(() => browser.close());

async function open(t, mount, options = {}, argument = undefined) {
  const context = await browser.newContext({ reducedMotion: 'reduce', ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  // Nothing in these tests may leave the page.
  await page.route('**/*', (route) => route.abort());
  await page.setContent(
    `<style>${styles}</style><button id="before">Before</button><div id="root"></div><button id="after">After</button>`,
  );
  await page.addScriptTag({ content: script });
  await page.evaluate(mount, argument);
  return page;
}

const focused = (page) =>
  page.evaluate(
    () =>
      document.activeElement.getAttribute('aria-label') ||
      document.activeElement.id ||
      document.activeElement.textContent.trim(),
  );

async function waitForFocus(page, locator) {
  const handle = await locator.elementHandle();
  await page.waitForFunction((element) => element === document.activeElement, handle);
}

test('the account menu follows Tab order and closes on Escape, outside clicks, and focus leaving', async (t) => {
  const page = await open(t, () => {
    const { createElement } = window.fixtureRequire('react');
    window.mount(
      createElement(window.component('AdministratorAccount'), {
        email: 'alex@example.com',
        pendingPilotRequests: 2,
      }),
    );
  });
  const trigger = page.getByRole('button', { name: 'Administrator menu for alex@example.com' });
  const menu = page.getByRole('navigation', { name: 'Administrator account' });
  assert.equal(await page.getByRole('menuitem').count(), 0);

  await trigger.focus();
  await page.keyboard.press('Enter');
  await menu.waitFor();
  for (const label of ['Account', 'Access requests 2', 'Church accounts', 'Sign out']) {
    await page.keyboard.press('Tab');
    assert.equal(await focused(page), label);
  }
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'after');
  await menu.waitFor({ state: 'hidden' });

  await trigger.focus();
  await page.keyboard.press('Enter');
  await menu.waitFor();
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(page), 'before');
  await menu.waitFor({ state: 'hidden' });

  await trigger.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await waitForFocus(page, trigger);

  await trigger.click();
  await menu.waitFor();
  await trigger.click();
  await menu.waitFor({ state: 'hidden' });
  await trigger.click();
  // Pressing plain text inside the menu must not dismiss it before a link can be used.
  await page.getByText('Signed in as').click();
  assert.equal(await menu.isVisible(), true);
  await page.evaluate(() => {
    window.followed = [];
    document.addEventListener('click', (event) => {
      const link = event.target.closest('a');
      if (!link) return;
      event.preventDefault();
      window.followed.push(link.getAttribute('href'));
    });
  });
  await page.getByRole('link', { name: 'Access requests 2' }).click();
  assert.deepEqual(await page.evaluate(() => window.followed), ['/pilot-requests']);
  await page.mouse.click(5, 500);
  await menu.waitFor({ state: 'hidden' });
});

test('Layers opens into its options from the keyboard and closes predictably', async (t) => {
  const page = await open(t, () => {
    const { createElement, useState } = window.fixtureRequire('react');
    const MapLayersControl = window.component('MapLayersControl');
    window.mount(
      createElement(() => {
        const [value, onChange] = useState('roadmap');
        return createElement(MapLayersControl, { value, onChange });
      }),
    );
  });
  const trigger = page.getByRole('button', { name: 'Choose map view' });
  const map = page.getByRole('button', { name: 'Map', exact: true });
  const satellite = page.getByRole('button', { name: 'Satellite' });

  await trigger.focus();
  await page.keyboard.press('Enter');
  await waitForFocus(page, map);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await map.waitFor({ state: 'detached' });
  await waitForFocus(page, trigger);

  await page.keyboard.press('Space');
  await waitForFocus(page, satellite);
  await page.keyboard.press('Escape');
  await satellite.waitFor({ state: 'detached' });
  await waitForFocus(page, trigger);

  await page.keyboard.press('Enter');
  await waitForFocus(page, satellite);
  await page.keyboard.press('Tab');
  await waitForFocus(page, trigger);
  assert.equal(await satellite.isVisible(), true);
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'after');
  await satellite.waitFor({ state: 'detached' });

  await trigger.click();
  await map.click();
  await map.waitFor({ state: 'detached' });
  await trigger.click();
  await page.mouse.click(5, 300);
  await map.waitFor({ state: 'detached' });
});

test('the printout leave dialog returns focus on Escape and shows a failed save inside it', async (t) => {
  const page = await open(t, () => {
    const { createElement, useState } = window.fixtureRequire('react');
    const PrintoutSettings = window.component('PrintoutSettings');
    const settings = { message: 'Saved message', reference: '' };
    window.fetch = () =>
      new Promise((resolve) => {
        window.finishSave = () =>
          resolve(Response.json({ error: 'Could not save right now' }, { status: 500 }));
      });
    const noop = () => {};
    window.mount(
      createElement(() => {
        const [pendingLeave, setPendingLeave] = useState(false);
        return createElement(PrintoutSettings, {
          active: true,
          onDirtyChange: noop,
          onDiscardAndLeave: noop,
          onSaveAndLeave: noop,
          onSaved: noop,
          onStay: () => setPendingLeave(false),
          onViewChange: () => setPendingLeave(true),
          pendingLeave,
          settings,
        });
      }),
    );
  });
  const region = page.getByRole('button', { name: 'Region' });
  const dialog = page.getByRole('alertdialog', { name: 'Save printout changes before leaving?' });
  await page.getByRole('textbox', { name: 'Message' }).fill('Edited message');

  // Repeated rounds matter: browsers force-close a dialog when Escape is pressed again.
  for (const _round of [1, 2, 3]) {
    await region.focus();
    await page.keyboard.press('Enter');
    await waitForFocus(page, dialog.getByRole('button', { name: 'Stay' }));
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await waitForFocus(page, region);
  }
  assert.equal(await page.getByRole('textbox', { name: 'Message' }).inputValue(), 'Edited message');

  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Save and continue' }).click();
  await page.waitForFunction(() => window.finishSave);
  for (const _press of [1, 2, 3]) await page.keyboard.press('Escape');
  assert.equal(await dialog.isVisible(), true);
  await page.evaluate(() => window.finishSave());
  await dialog.getByRole('alert').filter({ hasText: 'Could not save right now' }).waitFor();
  await dialog.getByRole('button', { name: 'Stay' }).click();
  await waitForFocus(page, region);
});

test('map settings keeps its draft through workspace updates and stays open while saving', async (t) => {
  const page = await open(t, () => {
    const { createElement, useState } = window.fixtureRequire('react');
    const HeatmapSettingsOverlay = window.component('HeatmapSettingsOverlay');
    const thresholds = { yellowAfterDays: 30, orangeAfterDays: 60, redAfterDays: 90 };
    window.outside = [];
    for (const type of ['pointerdown', 'click', 'focusin']) {
      for (const id of ['before', 'after']) {
        document.querySelector(`#${id}`).addEventListener(type, () => window.outside.push(type));
      }
    }
    window.fetch = (_url, request) =>
      new Promise((resolve) => {
        window.sent = JSON.parse(request.body);
        window.finishSave = () =>
          resolve(Response.json({ error: 'Ranges must increase' }, { status: 400 }));
      });
    window.mount(
      createElement(() => {
        const [isOpen, setOpen] = useState(false);
        const [, update] = useState(0);
        window.rerender = () => update((count) => count + 1);
        return createElement(
          'div',
          null,
          createElement('button', { id: 'settings', onClick: () => setOpen(true) }, 'Open'),
          createElement(HeatmapSettingsOverlay, {
            open: isOpen,
            showApartmentMarkers: false,
            thresholds,
            onClose: () => setOpen(false),
            onSaved() {},
            onShowApartmentMarkersChange() {},
          }),
        );
      }),
    );
  });
  const dialog = page.getByRole('dialog', { name: 'Map settings' });
  const yellow = page.getByRole('spinbutton', { name: /Yellow/ });
  const orange = page.getByRole('spinbutton', { name: /Orange/ });
  await page.locator('#settings').click();
  await waitForFocus(page, yellow);
  await orange.fill('75');
  await page.evaluate(() => window.rerender());
  assert.equal(await orange.inputValue(), '75');
  await waitForFocus(page, orange);

  await page.getByRole('button', { name: 'Save ranges' }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await focused(page), 'Close map settings');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(page), 'Save ranges');

  // Controls beside the map can be neither focused nor pressed while the dialog is open.
  const outside = await page.locator('#after').boundingBox();
  const pressOutside = () =>
    page.mouse.click(outside.x + outside.width / 2, outside.y + outside.height / 2);
  await page.evaluate(() => document.querySelector('#after').focus());
  assert.equal(await focused(page), 'Save ranges');

  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.finishSave);
  for (const field of await page.getByRole('spinbutton').all()) {
    assert.equal(await field.isDisabled(), true);
  }
  for (const _press of [1, 2, 3]) await page.keyboard.press('Escape');
  for (const key of ['Tab', 'Shift+Tab']) {
    await page.keyboard.press(key);
    await waitForFocus(page, dialog);
  }
  await pressOutside();
  await page.keyboard.press('Tab');
  assert.equal(await dialog.isVisible(), true);
  await page.evaluate(() => window.finishSave());
  await page.getByRole('alert').filter({ hasText: 'Ranges must increase' }).waitFor();
  await waitForFocus(page, page.getByRole('button', { name: 'Save ranges' }));
  assert.equal(await orange.inputValue(), '75');
  assert.equal(await page.evaluate(() => window.sent.orangeAfterDays), 75);

  // Selecting text and releasing outside the panel keeps the draft.
  const field = await orange.boundingBox();
  await page.mouse.move(field.x + 10, field.y + 10);
  await page.mouse.down();
  await page.mouse.move(10, 600);
  await page.mouse.up();
  assert.equal(await dialog.isVisible(), true);

  for (const _round of [1, 2, 3]) {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await waitForFocus(page, page.locator('#settings'));
    await page.keyboard.press('Enter');
    await waitForFocus(page, yellow);
    assert.equal(await orange.inputValue(), '60');
  }
  await pressOutside();
  await dialog.waitFor({ state: 'detached' });
  await waitForFocus(page, page.locator('#settings'));
  assert.deepEqual(await page.evaluate(() => window.outside), []);
});

test('map settings fits short phones and covers the whole workspace', async (t) => {
  for (const viewport of [
    { width: 320, height: 300 },
    { width: 1025, height: 700 },
  ]) {
    const page = await open(
      t,
      () => {
        const { createElement } = window.fixtureRequire('react');
        window.mount(
          createElement(window.component('HeatmapSettingsOverlay'), {
            open: true,
            showApartmentMarkers: false,
            thresholds: { yellowAfterDays: 30, orangeAfterDays: 60, redAfterDays: 90 },
            onClose() {},
            onSaved() {},
            onShowApartmentMarkersChange() {},
          }),
        );
      },
      { viewport },
    );
    const overlay = await page.getByRole('dialog', { name: 'Map settings' }).boundingBox();
    assert.deepEqual(overlay, { x: 0, y: 0, ...viewport });
    const panel = await page.locator('.heatmap-settings-dialog').boundingBox();
    assert.ok(panel.x >= 0 && panel.x + panel.width <= viewport.width);
    assert.ok(panel.y >= 0 && panel.y + panel.height <= viewport.height);
    await page.getByRole('button', { name: 'Save ranges' }).scrollIntoViewIfNeeded();
    const save = await page.getByRole('button', { name: 'Save ranges' }).boundingBox();
    assert.ok(save.y + save.height <= panel.y + panel.height);
  }
});

async function mountAccount(t, accessKind) {
  return open(
    t,
    (accessKind) => {
      const { createElement } = window.fixtureRequire('react');
      window.fetch = async () =>
        Response.json({ error: 'Could not update administrators. Try again.' }, { status: 500 });
      window.mount(
        createElement(window.component('ChurchAccount'), {
          account: { churchName: 'Test Church', accessKind },
          administratorEmail: 'alex@example.com',
          initialRoster: {
            administrators: [
              { id: 'you', name: 'Alex', email: 'alex@example.com', isCurrentUser: true },
              { id: 'sam', name: 'Sam', email: 'sam@example.com', isCurrentUser: false },
            ],
            invitations: [],
          },
        }),
      );
    },
    {},
    accessKind,
  );
}

test('removing an administrator cancels with Escape, including after a failed attempt', async (t) => {
  const page = await mountAccount(t, 'founding');
  const remove = page.getByRole('button', { name: 'Remove Sam' });
  const confirmation = page.getByRole('group', { name: 'Confirm administrator removal' });
  const cancel = confirmation.getByRole('button', { name: 'Cancel' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await waitForFocus(page, cancel);
  await page.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'detached' });
  await waitForFocus(page, remove);

  await page.keyboard.press('Enter');
  await confirmation.getByRole('button', { name: 'Remove administrator' }).click();
  await page.getByRole('alert').first().waitFor();
  await waitForFocus(page, cancel);
  await page.keyboard.press('Escape');
  await confirmation.waitFor({ state: 'detached' });
});

test('standard access reads as a quiet line under the church and keeps free-access wording separate', async (t) => {
  const standard = await mountAccount(t, 'standard');
  const label = standard.getByText('Standard access', { exact: true });
  await label.waitFor();
  assert.equal(await standard.getByRole('heading', { name: 'Access' }).count(), 0);
  const gap = await label.evaluate((element) => {
    const church = document.querySelector('.administrator-page-heading p');
    return element.getBoundingClientRect().top - church.getBoundingClientRect().bottom;
  });
  assert.ok(gap >= 0 && gap <= 12, `gap was ${gap}px`);

  const founding = await mountAccount(t, 'founding');
  await founding.getByRole('heading', { name: 'Founding church access' }).waitFor();
});

async function mountEditor(t, options, pendingLeave = false) {
  return open(
    t,
    async (pendingLeave) => {
      const { createElement, useSyncExternalStore } = window.fixtureRequire('react');
      const workspace = {
        id: 'region',
        churchName: 'Sample Church',
        name: 'Outreach Region',
        originAddress: '1 Sample Road',
        center: [-117.15, 33.5],
        radiusMiles: 1,
        boundaryShape: 'circle',
        apartmentSites: [],
        apartmentComplexes: [],
        segments: [],
        totals: { allSegments: 0, eligibleSegments: 0, allHomes: 0, eligibleHomes: 0 },
        import: {
          kind: 'overture',
          release: null,
          center: null,
          radiusMiles: null,
          completedAt: null,
          normalizerVersion: null,
          quality: null,
        },
      };
      window.calls = [];
      const snapshot = {
        kind: 'ready',
        accepted: workspace,
        displayed: workspace,
        draft: {
          originAddress: workspace.originAddress,
          center: workspace.center,
          radiusMiles: 1,
          boundaryShape: 'circle',
          activatedSegmentIds: [],
          excludedSegmentIds: [],
          apartmentStatuses: [],
        },
        dirty: pendingLeave,
        importRequired: false,
        canSave: pendingLeave,
        mutationLocked: pendingLeave,
        leaveProtection: 'free',
        warnBeforeUnload: false,
        setupRequired: false,
        operation: pendingLeave
          ? {
              kind: 'failed',
              target: 'import',
              message: 'The save result is unknown.',
              recovery: 'reload',
              placement: 'global',
            }
          : { kind: 'idle' },
        addressLookup: { kind: 'idle', candidate: null },
        apartment: null,
        lastImport: null,
        notice: '',
      };
      let view = snapshot;
      const listeners = new Set();
      const publish = (addressLookup) => {
        view = { ...view, addressLookup };
        for (const listener of listeners) listener();
      };
      const workflow = {
        edit: () => publish({ kind: 'idle', candidate: null }),
        recover: async () => window.calls.push('recover'),
        async resolveAddress(query) {
          window.calls.push(query);
          publish({ kind: 'failed', candidate: null, message: 'Could not resolve that address' });
          return { ok: false, message: 'Could not resolve that address' };
        },
      };
      const subscribe = (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      };
      const TerritoryEditor = window.component('TerritoryEditor');
      window.mount(
        createElement(() =>
          createElement(TerritoryEditor, {
            active: true,
            mapVisible: false,
            lifecycle: null,
            overlayRoot: null,
            mapsApiKey: '',
            onReturnToSetup() {},
            onStay() {},
            onViewChange() {},
            pendingLeave,
            view: useSyncExternalStore(subscribe, () => view),
            workflow,
          }),
        ),
      );
    },
    options,
    pendingLeave,
  );
}

test('road help describes touch or desktop selection for the device in use', async (t) => {
  const desktop = await mountEditor(t, {});
  await desktop.getByText(/Shift-click adds or removes roads/).waitFor();
  const touch = await mountEditor(t, {
    hasTouch: true,
    isMobile: true,
    viewport: { width: 820, height: 1180 },
  });
  await touch.getByText(/tap a road on the map/).waitFor();
  assert.equal(await touch.getByText(/Shift/).count(), 0);
});

test('Setup ties a failed address lookup to its field and returns focus when editing ends', async (t) => {
  const page = await mountEditor(t, {});
  await page.getByText('Region settings').click();
  await page.getByRole('button', { name: 'Change', exact: true }).click();
  const address = page.getByRole('textbox', { name: 'Church or address' });
  await waitForFocus(page, address);
  await address.fill('Nowhere');
  await page.keyboard.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Could not resolve that address' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), ['Nowhere']);
  await waitForFocus(page, address);
  assert.equal(await address.getAttribute('aria-invalid'), 'true');
  assert.equal(
    await address.evaluate((input) =>
      input
        .getAttribute('aria-describedby')
        .split(' ')
        .map((id) => document.getElementById(id).textContent)
        .join(' '),
    ),
    'Include the street, city, and state. Could not resolve that address',
  );
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await waitForFocus(page, page.getByRole('button', { name: 'Change', exact: true }));
});

test('an unconfirmed region save offers its recovery inside the leave dialog', async (t) => {
  const page = await mountEditor(t, {}, true);
  const dialog = page.getByRole('alertdialog', { name: 'Save region changes before leaving?' });
  await dialog.getByRole('button', { name: 'Reload to verify' }).click();
  assert.deepEqual(await page.evaluate(() => window.calls), ['recover']);
  assert.equal(await page.getByRole('alert').count(), 1);
});

test('onboarding shows address errors beside the address and other errors by the submit button', async (t) => {
  const page = await open(t, () => {
    const { createElement } = window.fixtureRequire('react');
    window.fetch = async () => Response.json({ error: window.failure }, { status: 400 });
    window.mount(
      createElement(window.component('ChurchOnboarding'), {
        churchName: 'Sample Church',
        initialTimeZone: 'America/Los_Angeles',
        mapsApiKey: '',
        timeZones: ['America/Los_Angeles'],
      }),
    );
  });
  const address = page.getByRole('textbox', { name: 'Church or address' });
  const submit = page.getByRole('button', { name: 'Continue to Region Setup' });
  const errorInField = () =>
    page.getByRole('alert').evaluate((alert) => !!alert.closest('.church-onboarding-field'));
  await submit.click();
  await waitForFocus(page, address);
  assert.equal(await errorInField(), true);
  assert.equal(await address.getAttribute('aria-invalid'), 'true');

  for (const [failure, inField] of [
    ['Could not resolve that church address', true],
    ['Time zone is invalid', false],
  ]) {
    await page.evaluate((failure) => {
      window.failure = failure;
    }, failure);
    await address.fill('1 Sample Road, Sample City, CA');
    await submit.click();
    await page.getByRole('alert').filter({ hasText: failure }).waitFor();
    assert.equal(await errorInField(), inField, failure);
  }
});
