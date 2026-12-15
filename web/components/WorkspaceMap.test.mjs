import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { decodePDFRawStream, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { chromium } from 'playwright';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const packageFile = (name, file, from = require) =>
  path.join(path.dirname(from.resolve(`${name}/package.json`)), file);
const fromDom = createRequire(require.resolve('react-dom'));
const source = (file) => new URL(file, import.meta.url);
const lib = (name) => source(`../lib/${name}.ts`);
const styles = [
  readFileSync(packageFile('maplibre-gl', 'dist/maplibre-gl.css'), 'utf8'),
  ...['globals.css', 'workspace.css'].map((file) =>
    readFileSync(source(`../app/${file}`), 'utf8').replace(/^@import[^\n]+\n/gm, ''),
  ),
].join('\n');
// Execute the production map component in a browser without a dev server or live tiles.
const browserModules = {
  react: packageFile('react', 'cjs/react.development.js'),
  'react/jsx-runtime': packageFile('react', 'cjs/react-jsx-runtime.development.js'),
  'react-dom': packageFile('react-dom', 'cjs/react-dom.development.js'),
  'react-dom/client': packageFile('react-dom', 'cjs/react-dom-client.development.js'),
  scheduler: packageFile('scheduler', 'cjs/scheduler.development.js', fromDom),
  'maplibre-gl': packageFile('maplibre-gl', 'dist/maplibre-gl.js'),
  WorkspaceMap: source('./WorkspaceMap.tsx'),
  ...Object.fromEntries(
    [
      'coverage',
      'google-maps-browser',
      'map-camera',
      'map-overlay-lifecycle',
      'maplibre-overlay-adapter',
      'open-map-style',
      'outreach-progress',
      'packet-selection',
      'territory-geometry',
      'territory-map-style',
      'workspace-map-readiness',
    ].map((name) => [name, lib(name)]),
  ),
};
const browserScript = `
  const process = { env: { NODE_ENV: 'development' } };
  const modules = {${Object.entries(browserModules)
    .map(([name, filename]) => {
      const text = readFileSync(filename, 'utf8');
      const code =
        filename instanceof URL
          ? ts.transpileModule(text, {
              compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                jsx: ts.JsxEmit.ReactJSX,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
              },
            }).outputText
          : text;
      return `${JSON.stringify(name)}: (require, module, exports) => {${code}\n}`;
    })
    .join(',')}};
  modules['open-map-base-style.json'] = (require, module) => {
    module.exports = ${readFileSync(source('../lib/open-map-base-style.json'), 'utf8')};
  };
  const cache = {};
  const load = (specifier) => {
    const name = specifier.replace(/^(@\\/lib\\/|\\.\\/)/, '').replace(/\\.ts$/, '');
    if (!cache[name]) {
      cache[name] = { exports: {} };
      modules[name](load, cache[name], cache[name].exports);
    }
    return cache[name].exports;
  };
  window.mountMap = (data, camera) => new Promise((resolve) => {
    load('react-dom/client').createRoot(document.getElementById('root')).render(
      load('react').createElement(load('WorkspaceMap').WorkspaceMap, {
        apiKey: '', camera, data, mapType: 'roadmap',
        onCameraChange() {}, onLifecycleChange: (lifecycle) => lifecycle && resolve(lifecycle),
      }),
    );
  });
`;

const transparentPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

async function pdfImages(bytes) {
  const document = await PDFDocument.load(bytes);
  return document.context
    .enumerateIndirectObjects()
    .map(([, object]) => object)
    .filter(
      (object) =>
        object instanceof PDFRawStream &&
        object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image') &&
        object.dict.get(PDFName.of('ColorSpace')) !== PDFName.of('DeviceGray'),
    );
}

test('a printed map keeps its rendered streets instead of a blank canvas', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await page.route('**/*', (route) => {
    const { hostname, pathname } = new URL(route.request().url());
    const headers = { 'access-control-allow-origin': '*' };
    if (hostname !== 'tiles.openfreemap.org') return route.abort();
    if (pathname === '/planet') {
      return route.fulfill({
        headers,
        json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/{z}/{x}/{y}.pbf'] },
      });
    }
    if (pathname.endsWith('.json')) return route.fulfill({ headers, json: {} });
    if (pathname.endsWith('.png')) {
      return route.fulfill({ headers, contentType: 'image/png', body: transparentPng });
    }
    return route.fulfill({ headers, contentType: 'application/x-protobuf', body: '' });
  });
  await page.setContent(
    `<style>${styles}</style><div id="root" style="position:relative;height:600px"></div>`,
  );
  await page.addScriptTag({ content: browserScript });
  await page.evaluate(async () => {
    const center = [0, 0];
    window.lifecycle = await window.mountMap(
      {
        churchId: 'church',
        territoryId: 'territory',
        territoryName: 'Synthetic region',
        center,
        bounds: [-0.03, -0.03, 0.03, 0.03],
        boundary: {
          type: 'Polygon',
          coordinates: [
            [
              [-0.03, -0.03],
              [0.03, -0.03],
              [0.03, 0.03],
              [-0.03, -0.03],
            ],
          ],
        },
        importGeneration: 1,
        overtureRelease: 'synthetic',
        buildingMode: 'overture_only',
        buildings: [],
        houseNumbers: [],
        attribution: { base: 'Base', roads: 'Roads', buildings: 'Buildings', fema: null },
      },
      { center, zoom: 14 },
    );
  });
  await page.getByText('Loading map…').waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    const { lifecycle } = window;
    const center = [0, 0];
    const street = {
      type: 'LineString',
      coordinates: [
        [-0.02, 0.01],
        [0.02, 0.01],
      ],
    };
    lifecycle.present({
      kind: 'progress',
      animated: false,
      cinematic: false,
      fitForPrint: true,
      position: 1,
      visible: true,
      progress: {
        mode: 'calendar',
        year: 2026,
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        dates: ['2026-01-02'],
        events: [],
        units: [
          {
            id: 'segment-one',
            kind: 'street',
            streetKey: 'main street',
            completedOn: '2026-01-02',
            estimatedHomes: 10,
            geometry: street,
          },
        ],
      },
      workspace: { center, segments: [{ geometry: street }], apartmentComplexes: [] },
    });
    await lifecycle.whenSettled(AbortSignal.timeout(20_000));
    // The print dialog opens after the settled frame has been composited.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });

  const images = await pdfImages(await page.pdf({ printBackground: true }));
  assert.ok(images.length > 0, 'the PDF contains no map image');
  // Completed streets use #d79b2b, which no other part of this page paints.
  const completedPixels = images.reduce((total, image) => {
    const pixels = decodePDFRawStream(image).decode();
    let count = 0;
    for (let index = 0; index < pixels.length; index += 3) {
      if (
        Math.abs(pixels[index] - 0xd7) < 12 &&
        Math.abs(pixels[index + 1] - 0x9b) < 12 &&
        Math.abs(pixels[index + 2] - 0x2b) < 12
      ) {
        count += 1;
      }
    }
    return total + count;
  }, 0);
  assert.ok(
    completedPixels > 500,
    `the printed map has ${completedPixels} completed-street pixels`,
  );
});
