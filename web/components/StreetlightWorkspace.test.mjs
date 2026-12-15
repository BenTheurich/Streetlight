import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import ts from 'typescript';

// Repository policy: these tests execute the production stylesheet in Chromium because clipping
// geometry and scrollbar gutters are computed-layout behavior, not stable source syntax.
const styles = ['globals.css', 'workspace.css']
  .map((filename) =>
    readFileSync(new URL(`../app/${filename}`, import.meta.url), 'utf8').replace(
      /^@import[^;]+;\s*/,
      '',
    ),
  )
  .join('\n');
const require = createRequire(import.meta.url);
const reactDirectory = path.dirname(require.resolve('react/package.json'));
const domDirectory = path.dirname(require.resolve('react-dom/package.json'));
const schedulerDirectory = path.dirname(
  createRequire(require.resolve('react-dom')).resolve('scheduler/package.json'),
);
// Execute the installed React runtime and production progress modules in a browser without a dev server.
const browserModules = {
  react: path.join(reactDirectory, 'cjs/react.development.js'),
  'react/jsx-runtime': path.join(reactDirectory, 'cjs/react-jsx-runtime.development.js'),
  'react-dom': path.join(domDirectory, 'cjs/react-dom.development.js'),
  'react-dom/client': path.join(domDirectory, 'cjs/react-dom-client.development.js'),
  scheduler: path.join(schedulerDirectory, 'cjs/scheduler.development.js'),
  OpenProgressMap: new URL('./OpenProgressMap.tsx', import.meta.url),
  useOutreachProgress: new URL('./useOutreachProgress.ts', import.meta.url),
  '@/lib/outreach-progress-workflow': new URL(
    '../lib/outreach-progress-workflow.ts',
    import.meta.url,
  ),
  './outreach-progress.ts': new URL('../lib/outreach-progress.ts', import.meta.url),
  ChurchOnboarding: new URL('./ChurchOnboarding.tsx', import.meta.url),
  StreetlightWorkspace: new URL('./StreetlightWorkspace.tsx', import.meta.url),
  '@/lib/google-maps-browser': new URL('../lib/google-maps-browser.ts', import.meta.url),
  '@/lib/coverage': new URL('../lib/coverage.ts', import.meta.url),
  '@/lib/region-setup-workflow': new URL('../lib/region-setup-workflow.ts', import.meta.url),
  '@/lib/territory-client': new URL('../lib/territory-client.ts', import.meta.url),
  '@/lib/territory-geometry': new URL('../lib/territory-geometry.ts', import.meta.url),
  '@/lib/territory-map-style': new URL('../lib/territory-map-style.ts', import.meta.url),
  '@/lib/product-capabilities': new URL('../lib/product-capabilities.ts', import.meta.url),
  './TerritoryEditor': new URL('./TerritoryEditor.tsx', import.meta.url),
  './OperationStatus': new URL('./OperationStatus.ts', import.meta.url),
  './ToolViewSwitcher': new URL('./ToolViewSwitcher.tsx', import.meta.url),
  './UnsavedChangesDialog': new URL('./UnsavedChangesDialog.tsx', import.meta.url),
  ...Object.fromEntries(
    [
      'apartment-mutation-state',
      'operation-state',
      'product-capabilities',
      'territory-client',
      'territory-draft',
      'territory-geometry',
      'territory-import',
    ].map((name) => [`./${name}.ts`, new URL(`../lib/${name}.ts`, import.meta.url)]),
  ),
};
const progressBrowserScript = `
  const process = { env: { NODE_ENV: 'development' } };
  const modules = {${Object.entries(browserModules)
    .map(([name, filename]) => {
      const source = readFileSync(filename, 'utf8');
      const code =
        filename instanceof URL
          ? ts.transpileModule(source, {
              compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                jsx: ts.JsxEmit.ReactJSX,
                target: ts.ScriptTarget.ES2022,
              },
            }).outputText
          : source;
      return `${JSON.stringify(name)}: (require, module, exports) => {${code}\n}`;
    })
    .join(',')}};
  modules['next/image'] = (require, module) => {
    module.exports.default = (props) => require('react').createElement('img', props);
  };
  modules['./StreetlightSelect'] = (require, module) => {
    module.exports.StreetlightSelect = ({ ariaLabel, onValueChange, options, ...props }) =>
      require('react').createElement('select', {
        ...props, 'aria-label': ariaLabel, onChange: (event) => onValueChange(event.target.value),
      }, options.map(({ value, label }) =>
        require('react').createElement('option', { key: value, value }, label)));
  };
  for (const name of ['AdministratorAccount', 'HeatmapSettingsOverlay', 'MapLayersControl',
    'OpenCoverageMap', 'PacketGenerator', 'PacketProposalMap', 'PrintoutSettings',
    'ReconciliationTool', 'WorkspaceMap', 'OpenTerritoryMap']) {
    modules['./' + name] = (require, module) => { module.exports[name] = () => null; };
  }
  modules['./OpenProgressMap'] = modules.OpenProgressMap;
  modules['./useOutreachProgress'] = modules.useOutreachProgress;
  modules['./OutreachProgress'] = (require, module) => {
    module.exports.WorkspaceProgressPanel = () => null;
  };
  modules['./CoverageDashboard'] = (require, module) => {
    module.exports.CoverageDashboard = ({ active }) => active
      ? require('react').createElement('aside', { 'data-testid': 'coverage' }, 'Coverage data') : null;
  };
  const cache = {};
  window.fixtureRequire = (name) => {
    if (!cache[name]) {
      cache[name] = { exports: {} };
      modules[name](window.fixtureRequire, cache[name], cache[name].exports);
    }
    return cache[name].exports;
  };
`;

async function mountOnboarding(t, failure = null) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: progressBrowserScript });
  await page.evaluate((failure) => {
    window.submissions = [];
    window.fetch = async (_url, init) => {
      window.submissions.push(JSON.parse(init.body));
      return Response.json({ error: 'Server validation response' }, { status: 400 });
    };
    class FakeAutocomplete extends HTMLElement {
      connectedCallback() {
        this.innerHTML = '<input aria-label="Address search">';
      }
    }
    customElements.define('fake-autocomplete', FakeAutocomplete);
    window.google = {
      maps: {
        importLibrary: async () => {
          if (failure === 'initialization') throw new Error('Places unavailable');
          return { PlaceAutocompleteElement: FakeAutocomplete };
        },
      },
    };
    window.selectAddress = (address, mode) => {
      const place = {
        formattedAddress: address,
        async fetchFields() {
          if (mode === 'failure') throw new Error('Details unavailable');
          if (mode === 'pending') {
            await new Promise((resolve) => {
              window.finishDetails = resolve;
            });
          }
        },
      };
      document.querySelector('fake-autocomplete').dispatchEvent(
        Object.assign(new Event('gmp-select'), {
          placePrediction: { toPlace: () => place },
        }),
      );
    };
    const { createElement } = window.fixtureRequire('react');
    const { createRoot } = window.fixtureRequire('react-dom/client');
    window.root = createRoot(document.querySelector('#root'));
    window.root.render(
      createElement(window.fixtureRequire('ChurchOnboarding').ChurchOnboarding, {
        churchName: 'Sample Church',
        initialTimeZone: 'America/Los_Angeles',
        mapsApiKey: failure === 'missing-key' ? '' : 'fake-key',
        timeZones: ['America/Los_Angeles'],
      }),
    );
  }, failure);
  await page.getByRole('button', { name: 'Continue to Region Setup' }).waitFor();
  if (!failure) await page.getByRole('textbox', { name: 'Address search' }).waitFor();
  return page;
}

async function selectedAddress(page, address = '1 Sample Road') {
  await page.evaluate((address) => window.selectAddress(address), address);
  await page.waitForFunction(
    (address) => document.querySelector('input[name="address"]').value === address,
    address,
  );
}

test('onboarding requires a new selection after the selected address is edited or cleared', async (t) => {
  const page = await mountOnboarding(t);
  for (const edited of ['Another church', '']) {
    await selectedAddress(page);
    await page.getByRole('textbox', { name: 'Address search' }).fill('1 Sample Road');
    await page.getByRole('textbox', { name: 'Address search' }).fill(edited);
    await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
    assert.deepEqual(await page.evaluate(() => window.submissions), []);
    assert.equal(
      await page.locator('.field-error').textContent(),
      'Choose your church or address from the suggestions.',
    );
  }
  await selectedAddress(page, '2 Sample Road');
  await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
  assert.equal((await page.evaluate(() => window.submissions))[0].address, '2 Sample Road');
});

test('late place details cannot restore an address after editing or replace a newer selection', async (t) => {
  const page = await mountOnboarding(t);
  await page.evaluate(() => window.selectAddress('Old address', 'pending'));
  await page.getByRole('textbox', { name: 'Address search' }).fill('Another church');
  await page.evaluate(() => window.finishDetails());
  await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
  assert.deepEqual(await page.evaluate(() => window.submissions), []);
  await page.evaluate(() => window.selectAddress('Old address', 'pending'));
  await selectedAddress(page, 'New address');
  await page.evaluate(() => window.finishDetails());
  await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
  assert.equal((await page.evaluate(() => window.submissions))[0].address, 'New address');
});

for (const failure of [
  'initialization',
  'missing-key',
  'details',
  'missing-address',
  'gmp-error',
]) {
  test(`onboarding permits a server-validated manual address after ${failure}`, async (t) => {
    const page = await mountOnboarding(
      t,
      ['initialization', 'missing-key'].includes(failure) ? failure : null,
    );
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    if (failure === 'details') {
      await selectedAddress(page);
      await page.evaluate(() => window.selectAddress('Unavailable place', 'failure'));
    } else if (failure === 'missing-address') {
      await page.evaluate(() => window.selectAddress(undefined));
    } else if (failure === 'gmp-error') {
      await page.evaluate(() =>
        document.querySelector('fake-autocomplete').dispatchEvent(new Event('gmp-error')),
      );
    }
    const address = page.getByRole('textbox', { name: 'Church or address' });
    await address.waitFor({ timeout: 3_000 });
    assert.equal(await address.inputValue(), '');
    await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
    assert.deepEqual(await page.evaluate(() => window.submissions), []);
    assert.equal(
      await page.locator('.field-error').textContent(),
      'Enter the full church address.',
    );
    await address.fill('123 Full Street, Sample City, CA');
    await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
    assert.equal(
      (await page.evaluate(() => window.submissions))[0].address,
      '123 Full Street, Sample City, CA',
    );
    assert.equal(await page.locator('.field-error').textContent(), 'Server validation response');
    assert.deepEqual(errors, []);
  });
}

test('onboarding offers manual entry when no suggestion matches', async (t) => {
  const page = await mountOnboarding(t);
  await page.evaluate(() => window.selectAddress('Old address', 'pending'));
  await page.getByRole('button', { name: 'Enter address manually' }).click();
  const address = page.getByRole('textbox', { name: 'Church or address' });
  await address.waitFor();
  assert.equal(await address.evaluate((input) => input === document.activeElement), true);
  await address.fill('123 Full Street, Sample City, CA');
  await page.evaluate(() => window.finishDetails());
  await page.evaluate(() => {
    const submit = window.fetch;
    window.fetch = async (...request) => {
      await submit(...request);
      throw new TypeError('Failed to fetch');
    };
  });
  await page.getByRole('button', { name: 'Continue to Region Setup' }).click();
  await page.getByRole('alert').filter({ hasText: 'Could not reach Streetlight.' }).waitFor();
  assert.equal(
    (await page.evaluate(() => window.submissions))[0].address,
    '123 Full Street, Sample City, CA',
  );
  assert.equal(await address.inputValue(), '123 Full Street, Sample City, CA');
});

for (const failure of ['none', 'initialization', 'details', 'gmp-error']) {
  test(`Region Setup permits manual address lookup with suggestion failure: ${failure}`, async (t) => {
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: progressBrowserScript });
    await page.evaluate(async (failure) => {
      const { createElement, useSyncExternalStore } = window.fixtureRequire('react');
      const { createRoot } = window.fixtureRequire('react-dom/client');
      const { createRegionSetupWorkflow } = window.fixtureRequire('@/lib/region-setup-workflow');
      const { TerritoryEditor } = window.fixtureRequire('./TerritoryEditor');
      class FakeAutocomplete extends HTMLElement {}
      customElements.define('fake-autocomplete', FakeAutocomplete);
      window.google = {
        maps: {
          importLibrary: async () => {
            if (failure === 'initialization') throw new Error('Places unavailable');
            return { PlaceAutocompleteElement: FakeAutocomplete };
          },
        },
      };
      let lookups = 0;
      const workflow = createRegionSetupWorkflow({
        initialSetup: true,
        onAccepted: async () => {},
        onLeaveReady() {},
        transport: {
          loadTerritory: async () =>
            Response.json({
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
            }),
          observeImport: async () => Response.json({ job: null, workspace: null }),
          resolveAddress: async () => {
            lookups += 1;
            return lookups === 1
              ? Response.json({ error: 'Could not resolve that church address' }, { status: 422 })
              : Response.json({ formattedAddress: '2 Sample Road', center: [-117.14, 33.51] });
          },
        },
      });
      workflow.start();
      function App() {
        const view = useSyncExternalStore(workflow.subscribe, workflow.getSnapshot);
        return view.kind === 'ready'
          ? createElement(TerritoryEditor, {
              active: true,
              mapVisible: false,
              lifecycle: null,
              overlayRoot: null,
              mapsApiKey: 'fake-key',
              onReturnToSetup() {},
              onStay() {},
              onViewChange() {},
              pendingLeave: false,
              view,
              workflow,
            })
          : null;
      }
      createRoot(document.querySelector('#root')).render(createElement(App));
    }, failure);
    await page.getByRole('button', { name: 'Change', exact: true }).click();
    if (failure === 'none') {
      await page.getByRole('button', { name: 'Enter address manually' }).click();
    } else {
      if (failure !== 'initialization') {
        await page.locator('fake-autocomplete').waitFor({ state: 'attached' });
        await page.evaluate((failure) => {
          const toPlace = () => ({
            fetchFields: async () => {
              throw new Error('Details unavailable');
            },
          });
          document
            .querySelector('fake-autocomplete')
            .dispatchEvent(
              failure === 'details'
                ? Object.assign(new Event('gmp-select'), { placePrediction: { toPlace } })
                : new Event('gmp-error'),
            );
        }, failure);
      }
      await page.getByRole('alert').filter({ hasText: 'Address search is unavailable.' }).waitFor();
    }
    const address = page.getByRole('textbox', { name: 'Church or address' });
    await address.fill('Nowhere');
    await page.getByRole('button', { name: 'Look up' }).click();
    await page
      .getByRole('alert')
      .filter({ hasText: 'Could not resolve that church address' })
      .waitFor();
    await address.fill('2 Sample Road');
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.getByRole('button', { name: 'Look up' }).click();
    await page.getByRole('button', { name: 'Use this address' }).click();
    assert.equal(await page.locator('.address-card strong').textContent(), '2 Sample Road');
  });
}

for (const coverageFails of [false, true]) {
  test(`first region save unlocks the mounted workspace when coverage ${coverageFails ? 'fails' : 'succeeds'}`, async (t) => {
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: progressBrowserScript });
    await page.evaluate((coverageFails) => {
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
          release: null,
          center: null,
          radiusMiles: null,
          completedAt: null,
          normalizerVersion: null,
          quality: null,
        },
      };
      const coverage = { ...territory, asOf: '2026-10-03', activePackets: [], latestBatch: null };
      window.saved = false;
      window.mapRequests = 0;
      let job = null;
      window.fetch = async (url, init) => {
        if (url === '/api/map') {
          window.mapRequests += 1;
          return Response.json({});
        }
        if (url === '/api/coverage')
          return coverageFails
            ? Response.json({ error: 'Temporary coverage failure' }, { status: 503 })
            : Response.json(coverage);
        if (url === '/api/territory/import') {
          return Response.json(
            job
              ? {
                  job: { ...job, status: 'succeeded', stage: 'saving' },
                  workspace: {
                    ...territory,
                    import: {
                      ...territory.import,
                      release: '2026-10-21.0',
                      center: territory.center,
                      radiusMiles: 1,
                      completedAt: '2026-10-03T12:00:00.000Z',
                      normalizerVersion: 12,
                    },
                  },
                }
              : { job: null, workspace: null },
          );
        }
        if (url === '/api/territory') {
          if (init?.method === 'PATCH') {
            window.saved = true;
            job = {
              id: 'first-import',
              status: 'queued',
              stage: 'queued',
              draft: JSON.parse(init.body),
              error: null,
              createdAt: '2026-10-03T12:00:00.000Z',
              updatedAt: '2026-10-03T12:00:00.000Z',
            };
            return Response.json({ job }, { status: 202 });
          }
          return Response.json(territory);
        }
        throw new Error(`Unexpected fixture request: ${url}`);
      };
      window
        .fixtureRequire('react-dom/client')
        .createRoot(document.querySelector('#root'))
        .render(
          window
            .fixtureRequire('react')
            .createElement(window.fixtureRequire('StreetlightWorkspace').StreetlightWorkspace, {
              administratorEmail: 'admin@example.com',
              setupOnly: true,
              initialData: coverage,
              initialPrintoutSettings: {},
              mapsApiKey: '',
            }),
        );
    }, coverageFails);
    await page.getByRole('button', { name: 'Save changes', exact: true }).waitFor();
    assert.equal(await page.getByRole('navigation', { name: 'Administrator tools' }).count(), 0);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await page.waitForFunction(() => window.saved);
    await page.getByRole('status').filter({ hasText: 'Street data refresh queued' }).waitFor();
    assert.equal(await page.getByRole('navigation', { name: 'Administrator tools' }).count(), 0);
    if (coverageFails) {
      await page
        .getByRole('status')
        .filter({ hasText: 'Reload if map totals have not refreshed.' })
        .waitFor();
    } else {
      await page.getByTestId('coverage').waitFor();
    }
    assert.equal(await page.getByRole('navigation', { name: 'Administrator tools' }).count(), 1);
    assert.equal(await page.evaluate(() => window.mapRequests), 2);
    assert.equal(
      await page.getByRole('button', { name: 'Setup', exact: true }).getAttribute('aria-pressed'),
      String(coverageFails),
    );
  });
}

test('progress map updates preserve visible ownership and unmount releases the final presentation', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: progressBrowserScript });
  await page.evaluate(() => {
    const { createElement } = window.fixtureRequire('react');
    const { createRoot } = window.fixtureRequire('react-dom/client');
    const { OpenProgressMap } = window.fixtureRequire('OpenProgressMap');
    const root = createRoot(document.querySelector('#root'));
    let current;
    window.events = [];
    const lifecycle = {
      present(value) {
        current = value;
        window.events.push(['present', value.position]);
        return () => {
          if (current === value) {
            current = null;
            window.events.push(['hidden', value.position]);
          }
        };
      },
    };
    window.update = (position) =>
      root.render(
        createElement(OpenProgressMap, {
          active: true,
          animated: true,
          cinematic: false,
          fitForPrint: false,
          lifecycle,
          position,
          progress: {},
          showLegend: true,
          workspace: {},
        }),
      );
    window.unmount = () => root.unmount();
    window.update(0);
  });
  await page.waitForFunction(() => window.events.length === 1);
  await page.evaluate(() => window.update(1));
  await page.waitForFunction(() => window.events.length >= 2);
  assert.deepEqual(await page.evaluate(() => window.events), [
    ['present', 0],
    ['present', 1],
  ]);
  await page.evaluate(() => window.unmount());
  assert.deepEqual(await page.evaluate(() => window.events), [
    ['present', 0],
    ['present', 1],
    ['hidden', 1],
  ]);
});

test('React commits the print presentation before map readiness and preserves it until afterprint', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: progressBrowserScript });
  await page.evaluate(() => {
    const { createElement } = window.fixtureRequire('react');
    const { createRoot } = window.fixtureRequire('react-dom/client');
    const { WorkspaceProgressMap } = window.fixtureRequire('OpenProgressMap');
    const { useOutreachProgress } = window.fixtureRequire('useOutreachProgress');
    const coverage = {
      asOf: '2026-08-02',
      apartmentComplexes: [],
      segments: [
        {
          id: '1',
          streetName: 'Main',
          roadGroupId: 'main',
          estimatedHomes: 10,
          geometry: {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [0.1, 0.1],
            ],
          },
          roots: [{ effectiveCoveredOn: '2026-02-20', packetId: 'packet' }],
        },
      ],
    };
    let presented;
    window.events = [];
    window.print = () => window.events.push('print');
    const lifecycle = {
      present(value) {
        presented = value;
        return () => {};
      },
      whenSettled() {
        window.events.push(
          `waiting:${presented.fitForPrint}:${document.querySelector('#stage').className}`,
        );
        return new Promise((resolve) => {
          window.settled = resolve;
        });
      },
    };
    function App() {
      const { workflow, displayMode, act } = useOutreachProgress({
        active: true,
        coverage,
        camera: { center: [1, 2], zoom: 13 },
        lifecycle,
        onCameraChange: (camera) => window.events.push(['restored', camera]),
      });
      window.act = act;
      return createElement(
        'div',
        { id: 'stage', className: displayMode },
        createElement(WorkspaceProgressMap, {
          active: true,
          lifecycle,
          workflow,
          workspace: coverage,
        }),
      );
    }
    createRoot(document.querySelector('#root')).render(
      createElement(window.fixtureRequire('react').StrictMode, null, createElement(App)),
    );
  });
  await page.waitForFunction(() => Boolean(window.act));
  await page.evaluate(() => {
    void window.act({ kind: 'print' });
  });
  await page.waitForFunction(() => Boolean(window.settled));
  assert.deepEqual(await page.evaluate(() => window.events), ['waiting:true:print']);
  await page.evaluate(() => window.settled());
  await page.waitForFunction(() => window.events.includes('print'));
  assert.equal(await page.locator('#stage').getAttribute('class'), 'print');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await page.waitForFunction(() => document.querySelector('#stage').className === 'admin');
  assert.deepEqual(await page.evaluate(() => window.events.at(-1)), [
    'restored',
    { center: [1, 2], zoom: 13 },
  ]);
});

test('print preparation uses the final paper map dimensions before opening the dialog', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1920, height: 945 } });

  await page.setContent(`
    <style>${styles}</style>
    <div class="territory-page progress-stage progress-print">
      <main class="territory-workspace">
        <section class="map-panel"></section>
        <aside class="territory-sidebar progress-stage-sidebar"></aside>
      </main>
    </div>
  `);

  const geometry = await page.locator('.territory-page').evaluate((element) => {
    const pageRect = element.getBoundingClientRect();
    const mapRect = element.querySelector('.map-panel').getBoundingClientRect();
    return {
      mapHeight: mapRect.height,
      mapWidth: mapRect.width,
      pageHeight: pageRect.height,
      pageWidth: pageRect.width,
    };
  });

  assert.equal(geometry.pageHeight, 816);
  assert.equal(geometry.pageWidth, 1056);
  assert.ok(Math.abs(geometry.mapHeight - 748.8) < 0.1);
  assert.ok(Math.abs(geometry.mapWidth - 672) < 0.1);
});

test('progress animation updates its map without rerendering the workspace shell', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: progressBrowserScript });
  await page.evaluate(() => {
    const { createElement } = window.fixtureRequire('react');
    const { createRoot } = window.fixtureRequire('react-dom/client');
    const { WorkspaceProgressMap } = window.fixtureRequire('OpenProgressMap');
    const { useOutreachProgress } = window.fixtureRequire('useOutreachProgress');
    const frames = new Map();
    let frameId = 0;
    window.requestAnimationFrame = (callback) => {
      frames.set(++frameId, callback);
      return frameId;
    };
    window.cancelAnimationFrame = (id) => frames.delete(id);
    window.advance = (time) => {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(time);
    };
    const coverage = {
      asOf: '2026-08-02',
      apartmentComplexes: [],
      segments: [
        {
          id: '1',
          streetName: 'Main',
          roadGroupId: 'main',
          estimatedHomes: 10,
          geometry: {
            type: 'LineString',
            coordinates: [
              [0, 0],
              [0.1, 0.1],
            ],
          },
          roots: [{ effectiveCoveredOn: '2026-02-20', packetId: 'packet' }],
        },
      ],
    };
    const lifecycle = {
      present(value) {
        window.position = value.position;
        return () => {};
      },
    };
    window.shellRenders = 0;
    function App() {
      window.shellRenders += 1;
      const { workflow, act, displayMode } = useOutreachProgress({
        active: true,
        coverage,
        camera: { center: [1, 2], zoom: 13 },
        lifecycle,
        onCameraChange() {},
      });
      window.act = act;
      return createElement(
        'div',
        { className: displayMode },
        createElement(WorkspaceProgressMap, {
          active: true,
          lifecycle,
          workflow,
          workspace: coverage,
        }),
      );
    }
    createRoot(document.querySelector('#root')).render(createElement(App));
  });
  await page.waitForFunction(() => window.position === 1);
  const renders = await page.evaluate(() => window.shellRenders);
  await page.evaluate(() => {
    void window.act({ kind: 'play' });
  });
  await page.waitForFunction(() => window.position === 0);
  await page.evaluate(() => {
    window.advance(0);
    window.advance(40);
  });
  await page.waitForFunction(() => window.position > 0 && window.position < 1);
  assert.equal(await page.evaluate(() => window.shellRenders), renders);
  await page.evaluate(() => {
    void window.act({ kind: 'exit' });
  });
});

test('Setup disclosure controls stay inside both horizontal clipping edges', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });

  await page.setContent(`
    <style>${styles}</style>
    <div class="territory-page">
      <details class="region-settings-disclosure" open style="width: 326px">
        <summary>Region settings</summary>
        <section class="territory-basics-section">
          <div class="region-settings-row">
            <h2>Church location</h2>
            <div class="address-card">
              <strong>31087 Nicolas Rd, Temecula, CA 92591, United States</strong>
              <button type="button">Change</button>
            </div>
          </div>
          <div class="region-settings-row">
            <div class="address-editor">
              <label>Church or address</label>
              <div>
                <gmp-place-autocomplete class="territory-place-autocomplete">
                  <span style="display: block; width: 320px">Address search</span>
                </gmp-place-autocomplete>
              </div>
              <div class="address-editor-actions"><button type="button">Cancel</button></div>
            </div>
          </div>
          <fieldset class="region-settings-row boundary-shape-control">
            <legend>Boundary shape</legend>
            <div><button class="active" type="button">Circle</button><button type="button">Square</button></div>
          </fieldset>
          <div class="region-settings-row radius-control">
            <input aria-label="Region boundary distance" max="5" min="1" type="range" value="5" />
          </div>
        </section>
      </details>
    </div>
  `);

  const range = page.getByRole('slider', { name: 'Region boundary distance' });
  await range.focus();
  const geometry = await page.locator('.region-settings-disclosure').evaluate((details) => {
    const boundary = details.getBoundingClientRect();
    const rangeInput = details.querySelector('input[type="range"]');
    const placeInput = details.querySelector('.territory-place-autocomplete');
    const addressCard = details.querySelector('.address-card');
    const addressText = addressCard.querySelector('strong');
    const addressButton = addressCard.querySelector('button');
    const shapeControl = details.querySelector('.boundary-shape-control > div');
    const rangeRect = rangeInput.getBoundingClientRect();
    const placeRect = placeInput.getBoundingClientRect();
    const addressRect = addressCard.getBoundingClientRect();
    const addressTextRect = addressText.getBoundingClientRect();
    const addressButtonRect = addressButton.getBoundingClientRect();
    const shapeRect = shapeControl.getBoundingClientRect();
    const rangeStyle = getComputedStyle(rangeInput);
    const addressStyle = getComputedStyle(addressCard);
    const outlineOutside = Math.max(
      0,
      Number.parseFloat(rangeStyle.outlineWidth) + Number.parseFloat(rangeStyle.outlineOffset),
    );
    return {
      boundary: { left: boundary.left, right: boundary.right },
      address: {
        background: addressStyle.backgroundColor,
        borderWidth: addressStyle.borderTopWidth,
        height: addressRect.height,
        left: addressRect.left,
        right: addressRect.right,
        textRight: addressTextRect.right,
        buttonLeft: addressButtonRect.left,
      },
      place: { left: placeRect.left, right: placeRect.right },
      range: {
        left: rangeRect.left - outlineOutside,
        right: rangeRect.right + outlineOutside,
      },
      shape: { height: shapeRect.height },
    };
  });

  assert.ok(geometry.range.left >= geometry.boundary.left - 0.5);
  assert.ok(geometry.range.right <= geometry.boundary.right + 0.5);
  assert.equal(geometry.address.borderWidth, '1px');
  assert.equal(geometry.address.background, 'rgb(250, 247, 240)');
  assert.equal(geometry.address.height, geometry.shape.height);
  assert.ok(geometry.address.left >= geometry.boundary.left - 0.5);
  assert.ok(geometry.address.right <= geometry.boundary.right + 0.5);
  assert.ok(geometry.address.textRight <= geometry.address.buttonLeft);
  assert.ok(geometry.place.left >= geometry.boundary.left - 0.5);
  assert.ok(geometry.place.right <= geometry.boundary.right + 0.5);
});

test('workspace scrollbars keep their themed gutter before content overflows', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });

  await page.setContent(`
    <style>${styles}</style>
    <div class="territory-page">
      <div class="sidebar-scroll" style="height: 120px; width: 326px">
        <div class="scrollbar-test-content">Content</div>
      </div>
      <div class="road-search-results"></div>
      <div class="apartment-search-results"></div>
      <div class="heatmap-settings-dialog"></div>
    </div>
  `);

  const scroller = page.locator('.sidebar-scroll');
  const widthBeforeOverflow = await page
    .locator('.scrollbar-test-content')
    .evaluate((element) => element.getBoundingClientRect().width);
  await page.locator('.scrollbar-test-content').evaluate((element) => {
    element.style.height = '300px';
  });
  const widthAfterOverflow = await page
    .locator('.scrollbar-test-content')
    .evaluate((element) => element.getBoundingClientRect().width);
  const scrollbarStyle = await scroller.evaluate((element) => ({
    gutter: getComputedStyle(element).scrollbarGutter,
    thumb: getComputedStyle(element, '::-webkit-scrollbar-thumb').backgroundColor,
    width: getComputedStyle(element, '::-webkit-scrollbar').width,
  }));
  const reservedGutters = await page
    .locator(
      '.sidebar-scroll, .road-search-results, .apartment-search-results, .heatmap-settings-dialog',
    )
    .evaluateAll((elements) =>
      elements.map((element) => getComputedStyle(element).scrollbarGutter),
    );
  const trackColors = await page
    .locator(
      '.sidebar-scroll, .road-search-results, .apartment-search-results, .heatmap-settings-dialog',
    )
    .evaluateAll((elements) =>
      elements.map(
        (element) => getComputedStyle(element, '::-webkit-scrollbar-track').backgroundColor,
      ),
    );

  assert.equal(widthAfterOverflow, widthBeforeOverflow);
  assert.deepEqual(reservedGutters, ['stable', 'stable', 'stable', 'stable']);
  assert.deepEqual(trackColors, [
    'rgba(0, 0, 0, 0)',
    'rgb(216, 207, 191)',
    'rgb(216, 207, 191)',
    'rgba(0, 0, 0, 0)',
  ]);
  assert.equal(scrollbarStyle.width, '8px');
  assert.equal(scrollbarStyle.thumb, 'rgb(148, 141, 131)');
});
