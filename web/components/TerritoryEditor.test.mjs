import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRegionSetupWorkflow } from '../lib/region-setup-workflow.ts';
import { browserModules } from '../test/browser-modules.mjs';
import { TerritoryEditor } from './TerritoryEditor.tsx';

const workspace = {
  id: 'new-region',
  churchName: 'Sample Church',
  name: 'Outreach Region',
  originAddress: '1 Sample Road',
  center: [-117.15, 33.5],
  radiusMiles: 1,
  boundaryShape: 'circle',
  import: {
    kind: 'overture',
    release: null,
    center: null,
    radiusMiles: null,
    completedAt: null,
    normalizerVersion: null,
    quality: null,
  },
  apartmentSites: [],
  apartmentComplexes: [],
  segments: [],
  totals: { allSegments: 0, eligibleSegments: 0, allHomes: 0, eligibleHomes: 0 },
};

function renderEditor(view, workflow) {
  return renderToStaticMarkup(
    createElement(TerritoryEditor, {
      active: true,
      mapVisible: false,
      lifecycle: null,
      overlayRoot: null,
      mapsApiKey: '',
      onReturnToSetup() {},
      onStay() {},
      onViewChange() {},
      pendingLeave: false,
      view,
      workflow,
    }),
  );
}

test('a fresh church can save its default region without making an edit', async (t) => {
  const workflow = createRegionSetupWorkflow({
    initialSetup: true,
    onAccepted: async () => undefined,
    onLeaveReady: () => undefined,
    transport: {
      loadTerritory: async () => Response.json(workspace),
      observeImport: async () => Response.json({ job: null, workspace: null }),
      saveTerritory: async () => assert.fail('rendering must not start an import'),
    },
  });
  t.after(workflow.start());
  await new Promise((resolve) => setImmediate(resolve));
  const view = workflow.getSnapshot();
  assert.equal(view.kind, 'ready');
  assert.equal(view.dirty, false);
  assert.equal(view.canSave, true);
  const markup = renderEditor(view, workflow);
  assert.match(markup, /<button(?![^>]*disabled)[^>]*>Save changes<\/button>/);
  assert.match(markup, /Saving will prepare the streets in your region/);
});

test('import recovery copy stays truthful and states the saved region once', async (t) => {
  const workflow = createRegionSetupWorkflow({
    initialSetup: true,
    onAccepted: async () => undefined,
    onLeaveReady: () => undefined,
    transport: {
      loadTerritory: async () => Response.json(workspace),
      observeImport: async () => Response.json({ job: null, workspace: null }),
    },
  });
  t.after(workflow.start());
  await new Promise((resolve) => setImmediate(resolve));
  const ready = workflow.getSnapshot();
  const markup = (operation, setupRequired) =>
    renderEditor({ ...ready, setupRequired, operation }, workflow);
  const failed = {
    kind: 'failed',
    target: 'import',
    message: 'Street data preparation failed.',
    recovery: 'retry',
    placement: 'surface',
  };

  const established = markup(failed, false);
  assert.equal(established.match(/still active/g).length, 1);
  assert.match(established, /Try save again/);
  const setup = markup(failed, true);
  assert.doesNotMatch(setup, /still active/);
  assert.match(setup, /Your setup choices are still here\./);

  for (const setupRequired of [true, false]) {
    const importing = markup(
      { kind: 'importing', stage: 'matching', placement: 'surface' },
      setupRequired,
    );
    assert.doesNotMatch(importing, /minute/);
  }

  const disconnected = { kind: 'disconnected', stage: 'matching', placement: 'surface' };
  const session = markup({ ...disconnected, reason: 'session' }, true);
  assert.match(session, /role="alert"/);
  assert.match(session, />Reload to sign in<\/button>/);
  const connection = markup({ ...disconnected, reason: 'connection' }, true);
  assert.match(connection, /Streetlight is disconnected/);
  assert.match(connection, />Check again<\/button>/);
});

test('Region Setup dates an earlier failed import and lists stored data warnings', async (t) => {
  const warnings = [
    'Address matching is below the 95% reliability target (91.0% matched).',
    '2 populated road groups still have no supported street name.',
  ];
  const quality = {
    totalAddresses: 100,
    assignedAddresses: 91,
    spatiallyAssignedAddresses: 0,
    inferredRoads: 0,
    unmatchedAddresses: 9,
    unresolvedClusters: 0,
    totalResidentialBuildings: 0,
    fallbackBuildings: 0,
    unmatchedResidentialBuildings: 0,
    populatedUnnamedRoads: 2,
    buildingAddressDisagreements: 0,
    warnings,
  };
  const workflow = createRegionSetupWorkflow({
    initialSetup: false,
    onAccepted: async () => undefined,
    onLeaveReady: () => undefined,
    transport: {
      loadTerritory: async () =>
        Response.json({ ...workspace, import: { ...workspace.import, quality } }),
      observeImport: async () =>
        Response.json({
          job: {
            id: 'old-job',
            status: 'failed',
            stage: 'matching',
            draft: {
              originAddress: '9 Stale Road',
              center: [-117.2, 33.6],
              radiusMiles: 4,
              boundaryShape: 'square',
              activatedSegmentIds: [],
              excludedSegmentIds: [],
              apartmentStatuses: [],
            },
            error: 'Street data could not be downloaded. Try again in a few minutes.',
            createdAt: '2026-08-25 12:00:00',
            updatedAt: '2026-08-25 12:01:00',
          },
          workspace: null,
        }),
      saveTerritory: async () => assert.fail('a historical failure must not retry'),
    },
  });
  t.after(workflow.start());
  await new Promise((resolve) => setImmediate(resolve));
  const view = workflow.getSnapshot();
  const markup = renderEditor(view, workflow);
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(
    new Date('2026-08-25T12:00:00Z'),
  );
  const text = markup.replace(/<!-- -->/g, '');
  assert.ok(text.includes(`The last street import, started ${date}, did not finish.`));
  assert.match(text, /Reason recorded then: Street data could not be downloaded\./);
  assert.match(text, /Review the current settings before saving\./);
  assert.doesNotMatch(text, /9 Stale Road|Try save again|role="alert"/);
  for (const warning of warnings) assert.ok(text.includes(warning));

  const without = renderEditor({ ...view, lastImport: null }, workflow);
  assert.doesNotMatch(without, /last street import/);
});

test('Select roads is offered only where a mouse or trackpad can drag', async (t) => {
  const script = browserModules(
    ['react', 'react-dom/client', '@/components/TerritoryEditor', '@/lib/region-setup-workflow'],
    {
      './OpenTerritoryMap':
        'exports.OpenTerritoryMap = (props) => { window.armed = props.boxSelectionArmed; return null; };',
    },
  );
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  async function open(options, hybrid = false) {
    const context = await browser.newContext(options);
    t.after(() => context.close());
    const page = await context.newPage();
    await page.setContent('<div id="overlay"></div><div id="root"></div>');
    if (hybrid) {
      // Emulation cannot pair touch with a mouse, so report a touchscreen laptop and allow unplugging.
      await page.evaluate(() => {
        const list = new EventTarget();
        list.matches = false;
        window.unplugMouse = () => {
          list.matches = true;
          list.dispatchEvent(new Event('change'));
        };
        const matchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query) =>
          query === 'not all and (any-pointer: fine)'
            ? list
            : query === '(pointer: coarse)'
              ? { ...list, matches: true }
              : matchMedia(query);
      });
    }
    await page.addScriptTag({ content: script });
    await page.evaluate((workspace) => {
      const { createElement, useState, useSyncExternalStore } = window.fixtureRequire('react');
      const { TerritoryEditor } = window.fixtureRequire('@/components/TerritoryEditor');
      const workflow = window
        .fixtureRequire('@/lib/region-setup-workflow')
        .createRegionSetupWorkflow({
          initialSetup: false,
          onAccepted: async () => {},
          onLeaveReady() {},
          transport: {
            loadTerritory: async () => Response.json(workspace),
            observeImport: async () => Response.json({ job: null, workspace: null }),
          },
        });
      workflow.start();
      function App() {
        const view = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
        const [active, setActive] = useState(true);
        window.setActive = setActive;
        return view.kind === 'ready'
          ? createElement(TerritoryEditor, {
              active,
              mapVisible: true,
              lifecycle: null,
              overlayRoot: document.querySelector('#overlay'),
              mapsApiKey: '',
              onReturnToSetup() {},
              onStay() {},
              onViewChange() {},
              pendingLeave: false,
              view,
              workflow,
            })
          : null;
      }
      window
        .fixtureRequire('react-dom/client')
        .createRoot(document.querySelector('#root'))
        .render(createElement(App));
    }, workspace);
    await page.getByText('Road segments', { exact: true }).waitFor();
    return page;
  }

  const phone = await open({ hasTouch: true, isMobile: true });
  await phone.getByText(/tap a road on the map/).waitFor();
  assert.equal(await phone.getByRole('button', { name: 'Select roads' }).count(), 0);
  assert.equal(await phone.getByRole('searchbox', { name: 'Find road segments' }).count(), 1);

  for (const hybrid of [false, true]) {
    const page = await open({}, hybrid);
    const tool = page.getByRole('button', { name: 'Select roads' });
    await page.getByText(/Shift-drag selects road segments/).waitFor();
    await tool.click();
    await page.waitForFunction(() => window.armed);

    // Leaving Region disarms the tool instead of waiting for a drag on return.
    await page.evaluate(() => window.setActive(false));
    await page.waitForFunction(() => !window.armed);
    await page.evaluate(() => window.setActive(true));
    await tool.waitFor();
    assert.equal(await tool.getAttribute('aria-pressed'), 'false');

    if (hybrid) {
      await tool.click();
      await page.waitForFunction(() => window.armed);
      await page.evaluate(() => window.unplugMouse());
      await tool.waitFor({ state: 'detached' });
      await page.waitForFunction(() => !window.armed);
      await page.getByText(/tap a road on the map/).waitFor();
    }
  }
});
