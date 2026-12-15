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
  await page.route('**/*', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/packet-proposals') return route.fulfill({ json: proposals });
    if (pathname === '/api/batches/finalize') return route.fulfill({ json: batch });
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
        onFinalized: async (latestBatch) =>
          setCoverage((current) => ({ ...current, latestBatch, activePackets: 1 })),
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

test('a finalized batch becomes read-only, names the next step, and resets for the next batch', async (t) => {
  const page = await mount(t, { latestBatch: null, activePackets: 0, qualityWarnings: [] });
  const note = page.getByText('Newest batch includes any completed or discarded sheets.');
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
  assert.equal(await note.count(), 0);

  await page.evaluate(() => window.setCoverage((current) => ({ ...current, activePackets: 0 })));
  await note.waitFor();

  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('heading', { name: 'Proposals' }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: /Batch name/ }).inputValue(), '');
});

test('saved import warnings stay visible without blocking generation', async (t) => {
  const warning = 'Address matching is below the 95% reliability target (91.0% matched).';
  const page = await mount(t, {
    latestBatch: null,
    activePackets: 0,
    qualityWarnings: [warning, '2 populated road groups still have no supported street name.'],
  });
  await page.getByText(warning).waitFor();
  await page.getByText('2 populated road groups').waitFor();
  await page.getByRole('button', { name: 'Generate proposals' }).click();
  await page.getByRole('heading', { name: 'Proposals' }).waitFor();
  await page.getByText(warning).waitFor();
});
