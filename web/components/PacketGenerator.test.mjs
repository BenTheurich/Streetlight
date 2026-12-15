import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const packageFile = (owner, name, file) =>
  path.join(path.dirname(createRequire(owner).resolve(`${name}/package.json`)), file);
const domEntry = require.resolve('react-dom');
const runtime = {
  react: packageFile(import.meta.url, 'react', 'cjs/react.development.js'),
  'react/jsx-runtime': packageFile(
    import.meta.url,
    'react',
    'cjs/react-jsx-runtime.development.js',
  ),
  'react-dom': packageFile(import.meta.url, 'react-dom', 'cjs/react-dom.development.js'),
  'react-dom/client': packageFile(
    import.meta.url,
    'react-dom',
    'cjs/react-dom-client.development.js',
  ),
  scheduler: packageFile(domEntry, 'scheduler', 'cjs/scheduler.development.js'),
};
const sources = {
  PacketGenerator: './PacketGenerator.tsx',
  './OperationStatus': './OperationStatus.ts',
  './ToolViewSwitcher': './ToolViewSwitcher.tsx',
  './packet-download-progress': './packet-download-progress.ts',
  '@/lib/packet-preparation': '../lib/packet-preparation.ts',
  '@/lib/product-capabilities': '../lib/product-capabilities.ts',
  './operation-state.ts': '../lib/operation-state.ts',
};
const compile = (file) =>
  ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
const modules = [
  ...Object.entries(runtime).map(([name, file]) => [name, readFileSync(file, 'utf8')]),
  ...Object.entries(sources).map(([name, file]) => [name, compile(file)]),
].map(([name, code]) => `${JSON.stringify(name)}: (require, module, exports) => {${code}\n}`);
const script = `
  const process = { env: { NODE_ENV: 'development' } };
  const modules = {${modules.join(',')}};
  const cache = {};
  window.fixtureRequire = (name) => {
    if (!cache[name]) {
      cache[name] = { exports: {} };
      modules[name](window.fixtureRequire, cache[name], cache[name].exports);
    }
    return cache[name].exports;
  };
`;
const styles = ['globals.css', 'workspace.css']
  .map((file) =>
    readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8').replace(
      /^@import[^;]+;\s*/,
      '',
    ),
  )
  .join('\n');

const proposal = {
  targetHomes: 30,
  estimatedHomes: 30,
  coverageClass: 'red',
  segments: [
    {
      id: 'segment-a',
      estimatedHomes: 30,
      geometry: {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [0, 0.01],
        ],
      },
    },
  ],
  start: { address: '1 Main Street', position: [0, 0] },
  streetNames: ['Main Street'],
};
const proposals = {
  proposals: [proposal],
  warnings: [],
  proposalFingerprint: 'a'.repeat(64),
  proposalIndexes: [0],
};
const batch = {
  id: 'batch-a',
  name: 'Easter outreach',
  finalizedAt: '2026-09-05T00:00:00Z',
  packetCount: 1,
  estimatedHomes: 30,
  packets: [{ ...proposal, id: 'packet-a', code: 'A-001' }],
};

async function mount(t, props) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  // Every request is answered here, so the fixture never reaches a server or provider.
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/packet-proposals') return route.fulfill({ json: proposals });
    if (pathname === '/api/batches/finalize') return route.fulfill({ json: batch });
    if (pathname === '/api/packets/pdf') await page.pdfGate;
    if (pathname === '/api/packets/pdf' && page.pdfFails)
      return route.fulfill({ status: 502, json: { error: 'Could not render packet maps' } });
    if (pathname === '/api/packets/pdf')
      return route.fulfill({
        body: '%PDF-1.4',
        contentType: 'application/pdf',
        headers: { 'content-disposition': 'attachment; filename="streetlight-batch.pdf"' },
      });
    return route.fulfill({
      body: `<!doctype html><style>${styles}</style><div id="root"></div>`,
      contentType: 'text/html',
    });
  });
  await page.goto('http://streetlight.test/');
  await page.addScriptTag({ content: script });
  await page.evaluate((initial) => {
    const { createElement, useState } = window.fixtureRequire('react');
    const { PacketGenerator } = window.fixtureRequire('PacketGenerator');
    function Fixture() {
      const [result, setResult] = useState(null);
      const [selectedIndex, setSelectedIndex] = useState(null);
      const [coverage, setCoverage] = useState(initial);
      window.setCoverage = setCoverage;
      return createElement(PacketGenerator, {
        active: true,
        ...coverage,
        result,
        selectedIndex,
        onFinalized: async (latestBatch) => {
          if (initial.refreshFails) throw new Error('Coverage refresh failed');
          setCoverage((current) => ({ ...current, latestBatch, activePackets: 1 }));
        },
        onResultChange: setResult,
        onSelectedIndexChange: setSelectedIndex,
        onViewChange() {},
      });
    }
    window
      .fixtureRequire('react-dom/client')
      .createRoot(document.querySelector('#root'))
      .render(createElement(Fixture));
  }, props);
  await page.getByRole('button', { name: 'Generate proposals' }).waitFor();
  return page;
}

const primaryActions = (page) =>
  page
    .locator(
      'button:visible:not(.secondary, .danger, .packet-card-button, .packet-proposal-delete, .tool-view-switcher *)',
    )
    .allTextContents();

async function finalize(page) {
  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('button', { name: 'Finalize & download' }).click();
  await page.getByRole('button', { name: 'Confirm finalization' }).click();
}

test('each packet state has one primary action and names saved batches apart from proposals', async (t) => {
  const page = await mount(t, {
    latestBatch: { id: 'batch-old', name: 'Spring', packetCount: 2, estimatedHomes: 60 },
    activePackets: 2,
    qualityWarnings: [],
  });
  const newest = page.getByRole('button', { name: 'Download newest batch' });
  const active = page.getByRole('button', { name: /^Download all active packets/ });
  assert.deepEqual(await primaryActions(page), ['Generate proposals']);
  assert.equal(await newest.isEnabled(), true);

  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('button', { name: 'Download previous batch' }).waitFor();
  assert.deepEqual(await primaryActions(page), ['Finalize & download']);
  assert.equal(await newest.count(), 0);

  await page.getByRole('button', { name: 'Finalize & download' }).click();
  assert.deepEqual(await primaryActions(page), ['Confirm finalization']);

  await page.getByRole('button', { name: 'Confirm finalization' }).click();
  await page.getByText('Packet PDF sent to your browser').waitFor();
  assert.deepEqual(await primaryActions(page), ['Download finalized batch']);
  assert.equal(await newest.isEnabled(), true);
  assert.equal(await active.isEnabled(), true);
  const request = page.waitForRequest(/\/api\/packets\/pdf/);
  await page.getByRole('button', { name: 'Download finalized batch' }).click();
  assert.equal(new URL((await request).url()).search, '?scope=batch&batchId=batch-a');

  await page.getByText('Packet PDF sent to your browser').waitFor();
  await page.evaluate(() => window.setCoverage((current) => ({ ...current, activePackets: 0 })));
  await page.getByRole('button', { name: 'Download all active packets (0)' }).waitFor();
  assert.deepEqual(await primaryActions(page), ['Generate proposals']);
  assert.equal(
    await page.getByRole('button', { name: 'Download finalized batch' }).isEnabled(),
    true,
  );

  // Another administrator's newer batch is also fully reconciled.
  await page.evaluate(() =>
    window.setCoverage((current) => ({
      ...current,
      latestBatch: { id: 'batch-b', name: 'Summer', packetCount: 1, estimatedHomes: 30 },
    })),
  );
  await newest.waitFor();
  assert.deepEqual(await primaryActions(page), ['Generate proposals']);
  await page.evaluate(() => window.setCoverage((current) => ({ ...current, activePackets: 1 })));
  await page.getByRole('button', { name: 'Download all active packets (1)' }).waitFor();
  assert.deepEqual(await primaryActions(page), ['Download finalized batch']);
});

test('a failed PDF stays retryable for its own batch after the totals refresh fails and sizes change', async (t) => {
  const page = await mount(t, {
    latestBatch: null,
    activePackets: 0,
    qualityWarnings: [],
    refreshFails: true,
  });
  page.pdfFails = true;
  await finalize(page);
  await page.getByRole('button', { name: 'Try finalized batch again' }).waitFor();
  assert.deepEqual(await primaryActions(page), ['Try finalized batch again']);
  assert.equal(await page.getByRole('button', { name: 'Try this batch again' }).count(), 0);

  await page.getByRole('spinbutton', { name: 'Quantity' }).fill('2');
  page.pdfFails = false;
  const request = page.waitForRequest(/\/api\/packets\/pdf/);
  await page.getByRole('button', { name: 'Try this batch again' }).click();
  assert.equal(new URL((await request).url()).search, '?scope=batch&batchId=batch-a');
  await page.getByText('Packet PDF sent to your browser').waitFor();
});

test('the server newest batch stays available after finalizing without changing the exact retry', async (t) => {
  const page = await mount(t, { latestBatch: null, activePackets: 0, qualityWarnings: [] });
  const searches = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/packets/pdf') searches.push(url.search);
  });
  page.pdfFails = true;
  await finalize(page);
  // Batch A is still the cached newest batch, but another administrator may have finalized since.
  const retry = page.getByRole('button', { name: 'Try finalized batch again' });
  await retry.waitFor();
  page.pdfFails = false;
  await retry.click();
  await page.getByText('Packet PDF sent to your browser').waitFor();
  await page.getByRole('button', { name: 'Download newest batch' }).click();
  await page.getByText('Packet PDF sent to your browser').waitFor();
  await page.getByRole('button', { name: 'Download finalized batch' }).click();
  await page.getByText('Packet PDF sent to your browser').waitFor();
  const exact = '?scope=batch&batchId=batch-a';
  assert.deepEqual(searches, [exact, exact, '?scope=newest', exact]);
  assert.deepEqual(await primaryActions(page), ['Download finalized batch']);
});

test('the previous batch keeps its name and claims no packet count while its PDF is prepared', async (t) => {
  const page = await mount(t, {
    latestBatch: { id: 'batch-old', name: 'Spring', packetCount: 2, estimatedHomes: 60 },
    activePackets: 2,
    qualityWarnings: [],
  });
  await page.getByRole('button', { name: 'Generate proposals' }).click();
  let finishPdf;
  page.pdfGate = new Promise((resolve) => {
    finishPdf = resolve;
  });
  page.pdfFails = true;
  await page.getByRole('button', { name: 'Download previous batch' }).click();
  const status = page.getByRole('status').filter({ hasText: 'Preparing previous batch PDF' });
  await status.waitFor();
  assert.match(await status.textContent(), /Preparing packet maps and PDF…/);
  finishPdf();
  await page.getByRole('button', { name: 'Try previous batch again' }).waitFor();
  assert.equal(await page.getByText('newest batch').count(), 0);
});

test('a finalized batch becomes read-only, names the next step, and resets for the next batch', async (t) => {
  const page = await mount(t, { latestBatch: null, activePackets: 0, qualityWarnings: [] });
  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('button', { name: 'Delete Packet 1 proposal' }).waitFor();
  await page.getByRole('textbox', { name: /Batch name/ }).fill('Easter outreach');
  await page.getByRole('button', { name: 'Finalize & download' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Confirm finalization' }).click();
  assert.equal((await download).suggestedFilename(), 'streetlight-batch.pdf');

  await page
    .getByRole('status')
    .filter({ hasText: 'open Packets > Reconcile and compare the sheets that remain' })
    .waitFor();
  await page.getByRole('heading', { name: 'Finalized batch' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Delete Packet/ }).count(), 0);
  assert.equal(await page.getByText('ready to review').count(), 0);
  await page.getByText('A batch download includes its completed and discarded sheets.').waitFor();

  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('heading', { name: 'Proposals' }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: /Batch name/ }).inputValue(), '');
});

test('saved import warnings stay visible without blocking generation', async (t) => {
  const unknown = 'A future importer warning.';
  const page = await mount(t, {
    latestBatch: null,
    activePackets: 0,
    qualityWarnings: [
      'Address matching is below the 95% reliability target (91.0% matched).',
      '2 populated road groups still have no supported street name.',
      unknown,
    ],
  });
  await page.getByText('Some tract estimates may be low.').waitFor();
  await page.getByText('Allow a few extra tracts when preparing these packets.').waitFor();
  const reasons = page.getByText(
    `91.0% of addresses matched (target 95%) · 2 unnamed road groups · ${unknown}`,
  );
  await reasons.waitFor();
  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('heading', { name: 'Proposals' }).waitFor();
  await reasons.waitFor();
});
