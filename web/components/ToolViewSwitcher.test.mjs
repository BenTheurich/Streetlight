import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserModules } from '../test/browser-modules.mjs';

const empty = (name) => `exports.${name} = () => null;`;
const script = browserModules(['react', 'react-dom/client', '@/components/StreetlightWorkspace'], {
  'next/image': 'exports.default = () => null;',
  ...Object.fromEntries(
    [
      'AdministratorAccount',
      'HeatmapSettingsOverlay',
      'MapLayersControl',
      'OpenCoverageMap',
      'OpenReconciliationOverlay',
      'OpenTerritoryMap',
      'PacketProposalMap',
      'StreetlightSelect',
      'WorkspaceMap',
    ].map((name) => [`./${name}`, empty(name)]),
  ),
  './OpenProgressMap': empty('WorkspaceProgressMap'),
  './OutreachProgress': empty('WorkspaceProgressPanel'),
  './useOutreachProgress':
    "exports.useOutreachProgress = () => ({ workflow: null, displayMode: 'admin', presentationButtonRef: null });",
});

async function mountWorkspace(t) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5_000);
  page.on('pageerror', (error) => t.diagnostic(error.stack));
  await page.setContent('<style>[hidden] { display: none; }</style><div id="root"></div>');
  await page.addScriptTag({ content: script });
  await page.evaluate(() => {
    const territory = {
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
        release: '2026-10-21.0',
        center: [-117.15, 33.5],
        radiusMiles: 1,
        completedAt: '2026-10-03T12:00:00.000Z',
        normalizerVersion: 12,
        quality: null,
      },
    };
    window.failSettings = false;
    window.fetch = async (url, init) => {
      if (url === '/api/territory') return Response.json(territory);
      if (url === '/api/territory/import') return Response.json({ job: null, workspace: null });
      if (url === '/api/settings')
        return window.failSettings
          ? Response.json({ error: 'Temporary settings failure' }, { status: 503 })
          : Response.json(JSON.parse(init.body));
      if (url === '/api/map') return Response.json({});
      return Response.json({ error: 'Not available in this fixture' }, { status: 503 });
    };
    window
      .fixtureRequire('react-dom/client')
      .createRoot(document.querySelector('#root'))
      .render(
        window
          .fixtureRequire('react')
          .createElement(
            window.fixtureRequire('@/components/StreetlightWorkspace').StreetlightWorkspace,
            {
              administratorEmail: 'admin@example.com',
              initialData: {
                ...territory,
                asOf: '2026-10-03',
                activePackets: 0,
                latestBatch: null,
                qualityWarnings: [],
              },
              initialPrintoutSettings: { message: '', reference: '' },
              mapsApiKey: '',
            },
          ),
      );
  });
  await page.getByRole('button', { name: 'Setup', exact: true }).waitFor();
  return page;
}

const button = (page, name) => page.getByRole('button', { name, exact: true });

// The destination switcher marks its own button, so this cannot match the view being left.
const selected = (page, name) => page.getByRole('button', { name, exact: true, pressed: true });

// Chromium keeps reporting a focused control for a moment after its panel is hidden, then moves focus
// to the body. Focus is only meaningful once it rests on something visible.
async function settleFocus(page) {
  await page.waitForFunction(() => document.activeElement.checkVisibility());
}

async function assertFocused(page, name) {
  await selected(page, name).waitFor();
  await settleFocus(page);
  const focused = await page.evaluate(() => ({
    label: document.activeElement.textContent,
    pressed: document.activeElement.getAttribute('aria-pressed'),
    visible: document.activeElement.checkVisibility(),
  }));
  assert.deepEqual(focused, { label: name, pressed: 'true', visible: true });
}

async function focusedSwitcherButton(page) {
  await settleFocus(page);
  return page.evaluate(
    () =>
      document.activeElement.closest('.tool-view-switcher') && document.activeElement.textContent,
  );
}

test('keyboard view changes keep focus on the selected switcher button', async (t) => {
  const page = await mountWorkspace(t);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);

  for (const [tool, from, to, label] of [
    ['Packets', 'Generate', 'Reconcile', 'Packet workflow'],
    ['Setup', 'Region', 'Printouts', 'Setup views'],
  ]) {
    await button(page, tool).focus();
    await page.keyboard.press('Enter');
    await selected(page, from).waitFor();
    assert.equal(await focusedSwitcherButton(page), null, 'opening a tool leaves focus on its tab');

    await button(page, to).focus();
    await page.keyboard.press('Enter');
    await assertFocused(page, to);
    assert.equal(await page.getByRole('navigation', { name: label }).count(), 1);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await focusedSwitcherButton(page), from);
    await page.keyboard.press('Space');
    await assertFocused(page, from);
    // Tab enters the rest of the destination switcher instead of skipping it.
    await page.keyboard.press('Tab');
    assert.equal(await focusedSwitcherButton(page), to);
  }
});

test('pointer view changes and other navigation do not move focus into a switcher', async (t) => {
  const page = await mountWorkspace(t);
  await button(page, 'Packets').click();
  await button(page, 'Reconcile').click();
  await selected(page, 'Reconcile').waitFor();
  assert.equal(await focusedSwitcherButton(page), null);

  // Activating the current view is not a change, so it must not affect a later one.
  await button(page, 'Reconcile').focus();
  await page.keyboard.press('Enter');
  await button(page, 'Coverage').click();
  await button(page, 'Generate packets').focus();
  await page.keyboard.press('Enter');
  await selected(page, 'Generate').waitFor();
  assert.equal(await focusedSwitcherButton(page), null);
});

test('focus follows an accepted unsaved-changes prompt and stays put when it is declined', async (t) => {
  const page = await mountWorkspace(t);
  const message = page.getByRole('textbox', { name: 'Message' });
  const prompt = page.getByRole('alertdialog');
  await button(page, 'Setup').click();
  await button(page, 'Printouts').click();

  const leaveByKeyboard = async (answer) => {
    await message.fill('New message');
    await button(page, 'Region').focus();
    await page.keyboard.press('Enter');
    await prompt.waitFor();
    if (!answer) return;
    await button(page, answer).focus();
    await page.keyboard.press('Enter');
  };

  await leaveByKeyboard('Stay');
  await prompt.waitFor({ state: 'detached' });
  assert.equal(await focusedSwitcherButton(page), 'Region');
  assert.equal(await message.isVisible(), true);

  // The declined keyboard request must not carry over to a pointer change.
  await button(page, 'Region').click();
  await button(page, 'Discard changes').click();
  await prompt.waitFor({ state: 'detached' });
  await selected(page, 'Region').waitFor();
  assert.equal(await focusedSwitcherButton(page), null);
  await button(page, 'Printouts').click();

  await leaveByKeyboard('Discard changes');
  await prompt.waitFor({ state: 'detached' });
  await assertFocused(page, 'Region');
  await button(page, 'Printouts').click();

  await page.evaluate(() => {
    window.failSettings = true;
  });
  await leaveByKeyboard();
  const save = prompt.getByRole('button', { name: /^Save/ });
  await save.focus();
  await page.keyboard.press('Enter');
  await prompt.getByText('Temporary settings failure').waitFor();
  assert.equal(await focusedSwitcherButton(page), null, 'a failed save keeps focus in the prompt');
  await page.evaluate(() => {
    window.failSettings = false;
  });
  await save.focus();
  await page.keyboard.press('Enter');
  await prompt.waitFor({ state: 'detached' });
  await assertFocused(page, 'Region');
});

test('focus follows the Region prompt to Printouts', async (t) => {
  const page = await mountWorkspace(t);
  await button(page, 'Setup').click();
  await page.locator('.region-settings-disclosure > summary').click();
  await page.getByRole('spinbutton').first().fill('2');
  await button(page, 'Printouts').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog').waitFor();
  await button(page, 'Discard changes').focus();
  await page.keyboard.press('Enter');
  await assertFocused(page, 'Printouts');
});

test('leaving in the same moment as a printout edit still asks first', async (t) => {
  const page = await mountWorkspace(t);
  const message = page.getByRole('textbox', { name: 'Message' });
  const prompt = page.getByRole('alertdialog');
  await button(page, 'Setup').click();
  await button(page, 'Printouts').click();

  // One task holds both events, so nothing the page schedules for later can run between them.
  const editAndLeave = (text, destination) =>
    button(page, destination).evaluate((target, value) => {
      const field = document.querySelector('#printout-settings-form textarea');
      const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      target.click();
    }, text);

  for (const destination of ['Region', 'Coverage']) {
    const returnToPrintouts = async () => {
      await selected(page, destination).waitFor();
      if (destination === 'Coverage') await button(page, 'Setup').click();
      else await button(page, 'Printouts').click();
      await message.waitFor();
    };
    const saved = await message.inputValue();

    await editAndLeave('Draft', destination);
    await prompt.waitFor();
    await button(page, 'Stay').click();
    await prompt.waitFor({ state: 'detached' });
    assert.equal(await message.inputValue(), 'Draft');

    // Undoing the edit is just as immediate: there is nothing left to ask about.
    await editAndLeave(saved, destination);
    await returnToPrintouts();
    assert.equal(await prompt.count(), 0);

    await editAndLeave('Draft', destination);
    await prompt.waitFor();
    await button(page, 'Discard changes').click();
    await prompt.waitFor({ state: 'detached' });
    await returnToPrintouts();
    assert.equal(await message.inputValue(), saved);

    await editAndLeave(`Kept for ${destination}`, destination);
    await prompt.waitFor();
    await button(page, 'Save and continue').click();
    await prompt.waitFor({ state: 'detached' });
    await returnToPrintouts();
    assert.equal(await message.inputValue(), `Kept for ${destination}`);
  }
});

test('an edit made as soon as a save finishes is kept and still asks before leaving', async (t) => {
  const page = await mountWorkspace(t);
  const message = page.getByRole('textbox', { name: 'Message' });
  const prompt = page.getByRole('alertdialog');
  await button(page, 'Setup').click();
  await button(page, 'Printouts').click();
  // Saving trims the trailing space, so the field is also replaced with the saved value.
  await message.fill('Saved ');
  await message.evaluate((field) => {
    new MutationObserver((_, observer) => {
      if (field.readOnly) return;
      observer.disconnect();
      window.savedValue = field.value;
      const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      set.call(field, 'Typed next');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }).observe(field, { attributeFilter: ['readonly'] });
  });
  await button(page, 'Save changes').click();
  await page.waitForFunction(() => window.savedValue !== undefined);
  assert.equal(await page.evaluate(() => window.savedValue), 'Saved');
  await button(page, 'Region').click();
  await prompt.waitFor();
  await button(page, 'Stay').click();
  await prompt.waitFor({ state: 'detached' });
  assert.equal(await message.inputValue(), 'Typed next');
});
