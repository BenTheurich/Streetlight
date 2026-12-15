import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserModules } from '../test/browser-modules.mjs';

const styles = ['globals.css', 'workspace.css']
  .map((file) =>
    readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8').replace(
      /^@import[^;]+;\s*/,
      '',
    ),
  )
  .join('\n');

const script = browserModules(['react', 'react-dom/client', '@/components/CoverageDashboard']);

async function mount(page) {
  await page.setContent(
    `<!doctype html><style>${styles}</style><main class="territory-workspace"><section class="map-panel"></section><div id="root" style="display: contents"></div></main>`,
  );
  await page.addScriptTag({ content: script });
  await page.evaluate(() => {
    const { createElement } = window.fixtureRequire('react');
    const root = window
      .fixtureRequire('react-dom/client')
      .createRoot(document.querySelector('#root'));
    window.show = (homes, active = true) =>
      root.render(
        createElement(window.fixtureRequire('@/components/CoverageDashboard').CoverageDashboard, {
          active,
          workspace: {
            activePackets: 0,
            latestBatch: null,
            segments: Object.entries(homes).map(([coverageClass, estimatedHomes]) => ({
              id: coverageClass,
              roadGroupId: coverageClass,
              streetName: `${coverageClass} Street`,
              geometry: {
                type: 'LineString',
                coordinates: [
                  [0, 0],
                  [0, 0.01],
                ],
              },
              estimatedHomes,
              eligible: true,
              excludedReason: null,
              lastCoveredOn: null,
              coverageClass,
              roots: [],
            })),
          },
          selectedSegmentId: null,
          onSelectSegment() {},
          onOpenPackets() {},
          onOpenReconciliation() {},
          onOpenHistory() {},
        }),
      );
  });
}

// Waits until the rendered chart shows these counts and any resize has been measured.
async function show(page, homes, active = true) {
  await page.evaluate(({ homes, active }) => window.show(homes, active), { homes, active });
  await page.waitForFunction(
    (counts) =>
      [...document.querySelectorAll('.coverage-distribution-segment')]
        .map((segment) => segment.textContent)
        .join() === counts,
    Object.values(homes)
      .map((count) => count.toLocaleString('en-US'))
      .join(),
  );
  await settle(page);
}

const settle = (page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

const layout = (page) =>
  page.locator('.coverage-distribution').evaluate((chart) => {
    const labels = [
      ...chart.querySelectorAll(
        '.coverage-distribution-marker strong, .coverage-distribution-total',
      ),
    ];
    const boxes = labels.map((label) => label.getBoundingClientRect());
    const sidebar = chart.closest('.territory-sidebar').getBoundingClientRect();
    return {
      overlaps: boxes.flatMap((a, index) =>
        boxes
          .slice(index + 1)
          .filter(
            (b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
          ),
      ).length,
      clipped: boxes.filter((box) => box.left < sidebar.left || box.right > sidebar.right).length,
      rows: new Set(boxes.map((box) => Math.round(box.top))).size,
      widths: [...chart.querySelectorAll('.coverage-distribution-segment')].map(
        (segment) => segment.getBoundingClientRect().width,
      ),
    };
  });

test('each distribution count carries its band color without overlapping another label', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  await mount(page);
  for (const homes of [
    { red: 8 },
    { green: 1204, yellow: 1310, orange: 1150, red: 1236 },
    { green: 60, yellow: 2400, orange: 45, red: 9800 },
  ]) {
    await show(page, homes);
    const total = Object.values(homes).reduce((sum, count) => sum + count, 0);
    assert.equal(
      await page.locator('.coverage-distribution-total').innerText(),
      `${total.toLocaleString('en-US')} homes total`,
    );
    const bands = await page.locator('.coverage-distribution-segment').evaluateAll((segments) =>
      segments.map((segment) => ({
        band: getComputedStyle(segment).backgroundColor,
        count: segment.textContent,
        swatch: getComputedStyle(segment.querySelector('.coverage-road-swatch')).backgroundColor,
      })),
    );
    assert.deepEqual(
      bands.map(({ count }) => count),
      Object.values(homes).map((count) => count.toLocaleString('en-US')),
    );
    for (const { band, swatch } of bands) assert.equal(swatch, band);
    assert.equal((await layout(page)).overlaps, 0, JSON.stringify(homes));
    if (process.env.SHOT_DIR)
      await page.locator('.coverage-distribution').screenshot({
        path: `${process.env.SHOT_DIR}/dist-${Object.keys(homes).length}-${total}.png`,
      });
  }
});

test('distribution labels stay separate at every sidebar width without spare rows', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await mount(page);
  const cases = [
    // [counts, most rows at 320px, most rows at 820px]
    [{ green: 2500, yellow: 16000, red: 31500 }, 2, 2],
    [{ green: 31500, yellow: 16000, red: 2500 }, 3, 2],
    [{ green: 120000, yellow: 240000, orange: 480000, red: 1160000 }, 3, 2],
    [{ green: 1160000, yellow: 480000, orange: 240000, red: 120000 }, 4, 3],
    [{ green: 1, yellow: 1, orange: 1, red: 250000 }, 4, 4],
    [{ green: 250000, yellow: 1, orange: 1, red: 1 }, 5, 5],
    [{ green: 7900, red: 92100 }, 2, 1],
    [{ green: 8100, red: 91900 }, 2, 1],
    [{ yellow: 1 }, 1, 1],
    [{ green: 1, red: 1 }, 2, 1],
  ];
  for (const width of [320, 390, 820, 901, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [homes, narrowRows, wideRows] of cases) {
      const label = `${width}px ${JSON.stringify(homes)}`;
      await show(page, homes);
      const result = await layout(page);
      if (process.env.SHOT_DIR) {
        console.log(label, result.rows, result.overlaps);
        await page.locator('.coverage-distribution').screenshot({
          path: `${process.env.SHOT_DIR}/w${width}-${Object.values(homes).join('-')}.png`,
        });
      }
      assert.equal(result.overlaps, 0, label);
      assert.equal(result.clipped, 0, label);
      if (width === 320) assert.ok(result.rows <= narrowRows, `${label} used ${result.rows} rows`);
      if (width === 820) assert.ok(result.rows <= wideRows, `${label} used ${result.rows} rows`);
      const total = Object.values(homes).reduce((sum, count) => sum + count, 0);
      const bar = result.widths.reduce((sum, band) => sum + band, 0);
      for (const [index, count] of Object.values(homes).entries())
        assert.ok(Math.abs(result.widths[index] / bar - count / total) < 0.005, label);
    }
  }
});

test('distribution labels are measured again after a resize or while Coverage was hidden', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 820, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mount(page);
  const homes = { green: 2500, yellow: 16000, red: 31500 };
  await show(page, homes);
  const wide = await layout(page);
  await page.setViewportSize({ width: 320, height: 900 });
  await settle(page);
  assert.equal((await layout(page)).overlaps, 0);
  await page.setViewportSize({ width: 820, height: 900 });
  await settle(page);
  assert.equal((await layout(page)).rows, wide.rows);

  await show(page, homes, false);
  await page.setViewportSize({ width: 320, height: 900 });
  await show(page, homes);
  assert.equal((await layout(page)).overlaps, 0);
  assert.deepEqual(errors, []);
});
