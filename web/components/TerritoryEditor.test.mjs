import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRegionSetupWorkflow } from '../lib/region-setup-workflow.ts';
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
