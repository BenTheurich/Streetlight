import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { AdministratorAccount } = await import('./AdministratorAccount.tsx');
const { MapLayersControl } = await import('./MapLayersControl.tsx');
const { OpenCoverageMap } = await import('./OpenCoverageMap.tsx');
const { OperationStatus } = await import('./OperationStatus.ts');
const { PrintoutSettings } = await import('./PrintoutSettings.tsx');

// Execute the shipped stylesheets around real controls: overlap, wrapping, and target size are
// computed layout.
const styles = ['globals.css', 'workspace.css']
  .map((file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/^@import[^\n]+\n/gm, '');

const html = (component, properties) => renderToStaticMarkup(createElement(component, properties));
const noop = () => {};
const account = html(AdministratorAccount, {
  email: 'alex@example.test',
  pendingPilotRequests: 3,
});
const coverageLegend = html(OpenCoverageMap, {
  active: true,
  apartmentComplexes: [],
  interactive: true,
  legend: [
    ['green', '0-89 days'],
    ['yellow', '90-179 days'],
    ['orange', '180-364 days'],
    ['red', '365+ days or never'],
    ['gray', 'Excluded'],
  ].map(([coverageClass, label]) => ({ coverageClass, label })),
  lifecycle: null,
  onOpenMapSettings: noop,
  onSelectSegment: noop,
  segments: [],
  selectedSegmentId: null,
  selectionSource: null,
  showApartmentMarkers: false,
});
const setupOverlay = `<div class="map-overlay-root">
  <div class="map-legend">
    <span><i class="included"></i> Included</span>
    <span><i class="excluded"></i> Excluded</span>
    <span><i class="hidden-road"></i> Hidden</span>
  </div>
  <div class="map-selection-tools">
    <button type="button"><svg viewBox="0 0 24 24"><path d="M4 9V4h5"/></svg>Select roads</button>
  </div>
</div>`;
const credits = (satellite) => `<span class="workspace-map-attribution">
  ${satellite ? '' : '<a href="#a">© OpenMapTiles</a> · '}<a href="#b">© OpenStreetMap</a> ·
  <a href="#c">Overture Maps</a> · <a href="#d">ORNL/FEMA</a> · <a href="#e">Credits</a></span>`;
const tabs = `<nav aria-label="Administrator tools" class="workspace-tools">${[
  ['Coverage', 'Coverage'],
  ['Packets', 'Packets'],
  ['Outreach progress', 'Progress'],
  ['Setup', 'Setup'],
]
  .map(
    ([long, short], index) => `<button class="${index ? '' : 'active'}" type="button">
      <span class="tool-label-long">${long}</span><span class="tool-label-short">${short}</span>
    </button>`,
  )
  .join('')}</nav>`;
const boundaryPanel = `<aside class="territory-sidebar tool-sidebar"><div class="sidebar-scroll">
  <details class="region-settings-disclosure" open><summary>Region settings</summary>
    <section class="territory-basics-section"><div class="region-settings-row radius-control">
      <div class="section-row"><h2>Boundary distance</h2>
        <label><input aria-label="Miles" type="number" value="5"><span>miles</span></label></div>
      <input aria-label="Region boundary distance" max="5" min="1" type="range" value="3">
      <div class="range-labels"><span>1 mile</span><span>5 miles</span></div>
    </div></section></details>
  <div class="packet-finalize"><label><span class="packet-finalize-label">Batch name
    <small>(optional)</small></span><input></label>
    <div class="packet-confirmation"><strong>Finalize this batch?</strong>
      <p>3 packets · 193 estimated tracts</p>
      <p>These streets will be reserved for this outreach.</p>
      <div><button class="secondary" type="button">Cancel</button>
        <button type="button">Confirm finalization</button></div></div></div>
  </div><div class="sidebar-actions"><div><button class="danger" type="button">Discard</button></div></div>
</aside>`;
const status = html(OperationStatus, {
  action: createElement('button', { type: 'button' }, 'Return to Setup'),
  detail:
    'Streetlight is preparing streets and addresses. You can keep using the saved region while it finishes.',
  headline: 'Updating your region',
  placement: 'global',
  tone: 'busy',
});

const workspace = ({ setup = false, setupOnly = false, satellite = false, busy = false } = {}) => `
  <!doctype html><meta name="viewport" content="width=device-width"><style>${styles}</style>
  <div class="territory-page">
    <header class="territory-header workspace-header">
      <div class="brand"><img alt="" width="24" height="40"><span class="wordmark">Streetlight</span></div>
      ${setupOnly ? '' : tabs}${account}
    </header>
    <main class="territory-workspace">
      <section class="map-panel">
        <div class="workspace-map-stack${satellite ? ' satellite' : ''}">${credits(satellite)}</div>
        ${html(MapLayersControl, { value: 'roadmap', onChange: noop })}
        ${setup || setupOnly ? setupOverlay : coverageLegend}
      </section>
      ${boundaryPanel}${busy ? status : ''}
    </main>
  </div>`;

let browser;
test.before(async () => {
  browser = await chromium.launch({ headless: true });
});
test.after(() => browser.close());

async function open(t, markup, width, height = width < 600 ? 844 : 1024) {
  const page = await browser.newPage({ viewport: { width, height } });
  t.after(() => page.close());
  await page.setContent(markup);
  return page;
}

// The widest labels allowed: ranges accept up to 3650 days.
async function showLongestLegend(page) {
  await page.evaluate(() => {
    const label = [...document.querySelectorAll('.coverage-legend span')].find((span) =>
      span.textContent.includes('or never'),
    );
    if (label) label.lastChild.textContent = ' 3650+ days or never';
  });
}

const floating = [
  '.administrator-account-trigger',
  '.workspace-tools',
  '.map-legend',
  '.operation-status.global',
  '.layers-trigger',
  '.map-selection-tools',
  '.workspace-map-attribution',
];

test('tablet and phone controls stay clear of each other in every map state', async (t) => {
  for (const width of [320, 360, 390, 600, 601, 768, 1024]) {
    for (const [name, options] of Object.entries({
      coverage: {},
      'coverage-busy': { busy: true },
      setup: { setup: true },
      'setup-satellite': { setup: true, satellite: true },
      initial: { setupOnly: true },
    })) {
      const page = await open(t, workspace(options), width);
      const result = await page.evaluate((selectors) => {
        const boxes = selectors.flatMap((selector) => {
          const element = document.querySelector(selector);
          return element ? [[selector, element.getBoundingClientRect()]] : [];
        });
        const overlaps = boxes.flatMap(([a, x], index) =>
          boxes
            .slice(index + 1)
            .filter(
              ([, y]) =>
                x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom,
            )
            .map(([b]) => `${a} and ${b}`),
        );
        const header = document.querySelector('.territory-header').getBoundingClientRect();
        const map = document.querySelector('.map-panel').getBoundingClientRect();
        return {
          overlaps,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          headerHeight: header.height,
          headerOverMap: header.bottom > map.top,
          mapHeight: map.height,
        };
      }, floating);
      assert.deepEqual(result.overlaps, [], `${name} at ${width}px`);
      assert.equal(result.overflow, 0, `${name} overflows at ${width}px`);
      assert.equal(result.headerOverMap, false);
      assert.ok(result.mapHeight >= 420, `${name} map was ${result.mapHeight}px at ${width}px`);
      if (options.setupOnly) assert.equal(result.headerHeight, 64);
      await page.close();
    }
  }
});

test('the desktop switcher still straddles the header over the map', async (t) => {
  const page = await open(t, workspace(), 1440, 900);
  const header = await page.locator('.territory-header').boundingBox();
  const switcher = await page.locator('.workspace-tools').boundingBox();
  assert.equal(header.height, 64);
  assert.ok(switcher.y < 64 && switcher.y + switcher.height > 64);
  assert.equal(Math.round(switcher.x + switcher.width / 2), 525);
});

test('a desktop background status leaves every map control usable', async (t) => {
  for (const width of [1025, 1100, 1280, 1440, 1920]) {
    for (const [name, options] of Object.entries({
      coverage: { busy: true },
      setup: { busy: true, setup: true },
    })) {
      const page = await open(t, workspace(options), width, 700);
      await showLongestLegend(page);
      const status = await page.locator('.operation-status.global').boundingBox();
      const map = await page.locator('.map-panel').boundingBox();
      assert.ok(status.x >= map.x && status.x + status.width <= map.x + map.width);
      assert.ok(status.width >= 380, `status was ${status.width}px wide at ${width}px`);
      for (const selector of [
        '.workspace-tools',
        '.map-legend',
        '.layers-trigger',
        '.map-selection-tools',
        '.workspace-map-attribution',
        '.territory-sidebar',
      ]) {
        const control = page.locator(selector);
        if (!(await control.count())) continue;
        const box = await control.boundingBox();
        assert.ok(
          status.x >= box.x + box.width ||
            box.x >= status.x + status.width ||
            status.y >= box.y + box.height ||
            box.y >= status.y + status.height,
          `status covers ${selector} in ${name} at ${width}px`,
        );
      }
      if (!options.setup) {
        await page.getByRole('button', { name: /map settings/i }).click({ trial: true });
      }
      await page.close();
    }
  }
});

test('the desktop legend clears the tool switcher without moving elsewhere', async (t) => {
  const legendTop = (page) =>
    page.evaluate(
      () =>
        document.querySelector('.map-legend').getBoundingClientRect().top -
        document.querySelector('.map-panel').getBoundingClientRect().top,
    );
  for (const width of [1024, 1025, 1280, 1400, 1401, 1440]) {
    for (const [name, options] of Object.entries({
      coverage: {},
      setup: { setup: true },
      initial: { setupOnly: true },
    })) {
      const page = await open(t, workspace(options), width, 700);
      await showLongestLegend(page);
      const narrowDesktop = width >= 1025 && width <= 1400 && !options.setupOnly;
      assert.equal(await legendTop(page), narrowDesktop ? 32 : 15, `${name} at ${width}px`);
      if (!options.setupOnly) {
        const legend = await page.locator('.map-legend').boundingBox();
        const tools = await page.locator('.workspace-tools').boundingBox();
        assert.ok(
          legend.y >= tools.y + tools.height + 8 || legend.x >= tools.x + tools.width + 8,
          `${name} legend is too close to the switcher at ${width}px`,
        );
      }
      if (name === 'coverage') {
        await page.getByRole('button', { name: /map settings/i }).click({ trial: true });
        // The full-screen progress views hide the header but keep the switcher in the document.
        await page.evaluate(() =>
          document.querySelector('.territory-page').classList.add('progress-stage'),
        );
        assert.equal(await legendTop(page), 15, `progress view at ${width}px`);
      }
      await page.close();
    }
  }
});

test('street facts and packet outcomes stay readable and tappable', async (t) => {
  const outcomes = ['Still here', 'Taken', 'Discarded']
    .map((label) => `<button class="reconciliation-outcome" type="button">${label}</button>`)
    .join('');
  for (const width of [320, 390, 1025, 1440]) {
    const page = await open(
      t,
      `<!doctype html><style>${styles}</style><div class="territory-page">
        <main class="territory-workspace"><section class="map-panel"></section>
        <aside class="territory-sidebar reconciliation-sidebar"><div class="sidebar-scroll">
        <section class="coverage-detail"><dl class="coverage-detail-facts">
          <div><dt>Last outreach</dt><dd>September 30, 2026</dd></div>
          <div><dt>Availability</dt><dd>Available for packets</dd></div></dl></section>
        <section class="reconciliation-active-section"><div class="reconciliation-list">
        <article class="reconciliation-card"><fieldset class="reconciliation-outcomes">
        ${outcomes}</fieldset></article></div></section></div></aside></main></div>`,
      width,
    );
    const controls = await page
      .locator('.coverage-detail-facts dd, .reconciliation-outcome')
      .evaluateAll((elements) =>
        elements.map((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const box = element.getBoundingClientRect();
          const text = range.getBoundingClientRect();
          return {
            button: element.tagName === 'BUTTON',
            fits: text.left >= box.left && text.right <= box.right,
            fontSize: Number.parseFloat(getComputedStyle(element).fontSize),
            height: box.height,
            lines: range.getClientRects().length,
            width: box.width,
          };
        }),
      );
    assert.equal(controls.length, 5);
    for (const { button, fits, fontSize, height, lines, width: controlWidth } of controls) {
      assert.equal(fontSize, 13);
      assert.equal(fits, true, `text leaves its control at ${width}px`);
      if (!button) continue;
      assert.equal(lines, 1, `an outcome wraps at ${width}px`);
      assert.ok(height >= 44 && controlWidth >= 44);
    }
    for (const outcome of await page.locator('.reconciliation-outcome').all()) {
      await outcome.click({ trial: true });
    }
    await page.close();
  }
});

test('reconciliation review totals stay legible in the sidebar', async (t) => {
  for (const width of [320, 1025]) {
    const metrics = [
      ['Recorded as completed', 128],
      ['Remaining active', 14],
      ['Permanently discarded', 3],
    ]
      .map(([label, count]) => `<div><dt>${label}</dt><dd>${count}</dd></div>`)
      .join('');
    const page = await open(
      t,
      `<!doctype html><style>${styles}</style><div class="territory-page">
        <main class="territory-workspace"><section class="map-panel"></section>
        <aside class="territory-sidebar reconciliation-sidebar"><div class="sidebar-scroll">
        <section class="reconciliation-review"><h2>Review reconciliation</h2>
        <dl class="progress-metrics">${metrics}</dl></section></div></aside></main></div>`,
      width,
    );
    const rows = await page.locator('.progress-metrics > div').evaluateAll((elements) =>
      elements.map((row) => {
        const [label, count] = [...row.children];
        return {
          sizes: [label, count].map((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
          aligned: label.getBoundingClientRect().right <= count.getBoundingClientRect().left,
          overflow: row.scrollWidth - row.clientWidth,
        };
      }),
    );
    assert.equal(rows.length, 3);
    for (const { sizes, aligned, overflow } of rows) {
      assert.ok(sizes[0] >= 12 && sizes[1] >= 16, `sizes were ${sizes}`);
      assert.equal(aligned, true);
      assert.ok(overflow <= 0);
    }
  }
});

test('a background status stays in view while a phone page scrolls', async (t) => {
  const page = await open(t, workspace({ busy: true }), 390);
  await page.evaluate(() => window.scrollTo(0, 400));
  const box = await page.locator('.operation-status.global').boundingBox();
  assert.ok(box.y >= 0 && box.y <= 10, `status top was ${box.y}px`);
});

test('workspace labels and controls keep readable sizes and 44px targets', async (t) => {
  for (const width of [390, 1440]) {
    const page = await open(t, workspace({ setup: true }), width, 900);
    const size = (selector) =>
      page
        .locator(selector)
        .first()
        .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
    for (const selector of [
      '.map-legend',
      '.range-labels span',
      '.packet-finalize label',
      '.workspace-tools button',
    ]) {
      assert.ok((await size(selector)) >= 12, `${selector} at ${width}px`);
    }
    assert.ok((await size('.packet-confirmation p')) >= 13);

    await page.getByRole('button', { name: /Administrator menu/ }).click();
    const links = await page.locator('.administrator-account-menu a').all();
    assert.equal(links.length, 4);
    for (const link of links) {
      assert.ok((await link.boundingBox()).height >= 44);
      assert.ok(
        (await link.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize))) >= 13,
      );
    }
    const badge = await page.locator('.administrator-account-badge').evaluate((element) => {
      const { backgroundColor, color } = getComputedStyle(element);
      const luminance = (value) =>
        value
          .match(/\d+/g)
          .slice(0, 3)
          .map((part) => part / 255)
          .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
          .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index], 0);
      const [low, high] = [luminance(backgroundColor), luminance(color)].sort((a, b) => a - b);
      return (high + 0.05) / (low + 0.05);
    });
    assert.ok(badge >= 4.5, `badge contrast was ${badge}`);
    await page.keyboard.press('Escape');

    for (const target of [
      page.getByRole('slider', { name: 'Region boundary distance' }),
      page.getByRole('spinbutton', { name: 'Miles' }),
      page.getByRole('button', { name: 'Choose map view' }),
      page.getByRole('button', { name: 'Select roads' }),
    ]) {
      assert.ok((await target.boundingBox()).height >= 44);
    }

    const danger = page.getByRole('button', { name: 'Discard' });
    await danger.hover();
    await page.waitForTimeout(250);
    assert.equal(
      await danger.evaluate((element) => getComputedStyle(element).backgroundColor),
      'rgb(255, 244, 241)',
    );
    await page.close();
  }
});

test('the footer preview keeps its packet code on one line inside the sheet', async (t) => {
  const settings = {
    message: 'Ye are the light of the world. Let your light so shine before men.',
    reference: 'Matthew 5:14',
  };
  for (const width of [320, 390, 1440]) {
    const page = await open(
      t,
      `<!doctype html><style>${styles}</style><div class="territory-page">
        <main class="territory-workspace"><section class="map-panel"></section>${html(
          PrintoutSettings,
          {
            active: true,
            onDirtyChange: noop,
            onDiscardAndLeave: noop,
            onSaved: noop,
            onSaveAndLeave: noop,
            onStay: noop,
            onViewChange: noop,
            pendingLeave: false,
            settings,
          },
        )}</main></div>`,
      width,
    );
    const sheet = await page.locator('.printout-preview-sheet').evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector(':scope > span'));
      return {
        lines: range.getClientRects().length,
        overflow: element.scrollWidth - element.clientWidth,
        message: element.querySelector('blockquote').getBoundingClientRect().width,
      };
    });
    assert.equal(sheet.lines, 1);
    assert.ok(sheet.overflow <= 0);
    assert.ok(sheet.message >= 80, `message column was ${sheet.message}px at ${width}px`);
    await page.close();
  }
});

test('the phone account button and Clear are full 44px targets', async (t) => {
  for (const width of [320, 390, 1440]) {
    const page = await open(t, workspace({ setup: true }), width, 900);
    await page.locator('.sidebar-scroll').evaluate((panel) => {
      panel.insertAdjacentHTML(
        'afterbegin',
        `<div class="road-selection-tray"><div class="section-row"><h3>2 segments selected</h3>
          <button class="text-button" type="button">Clear</button></div></div>`,
      );
    });
    for (const name of [/Administrator menu/, 'Clear']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      assert.ok(
        box.width >= 44 && box.height >= 44,
        `${name} was ${box.width}x${box.height} at ${width}px`,
      );
    }
    await page.close();
  }
});

test('map settings fields line up and keep each label on one line', async (t) => {
  const fields = ['Yellow', 'Orange', 'Red']
    .map(
      (color) => `<label><b style="font-weight: inherit">${color} starts at</b>
        <span><input type="number" value="180">days since last outreach</span></label>`,
    )
    .join('');
  for (const width of [320, 360, 390, 400, 401, 412, 1440]) {
    const page = await open(
      t,
      `<!doctype html><style>${styles}</style><dialog class="heatmap-settings-overlay">
        <div class="heatmap-settings-dialog"><form class="heatmap-settings-form">${fields}</form>
        </div></dialog>`,
      width,
    );
    const rows = await page.evaluate(() => {
      document.querySelector('dialog').showModal();
      return [...document.querySelectorAll('label')].map((label) => {
        const range = document.createRange();
        range.selectNodeContents(label.querySelector('b'));
        return {
          left: label.querySelector('input').getBoundingClientRect().left,
          lines: range.getClientRects().length,
          overflow: label.scrollWidth - label.clientWidth,
        };
      });
    });
    assert.equal(new Set(rows.map(({ left }) => left)).size, 1, `fields at ${width}px`);
    for (const { lines, overflow } of rows) {
      assert.equal(lines, 1, `label wraps at ${width}px`);
      assert.ok(overflow <= 0);
    }
    await page.close();
  }
});

test('Save stays at the bottom of the panel with or without Setup tabs', async (t) => {
  const tabsMarkup = '<div class="tool-view-switcher"><button>Region</button></div>';
  for (const height of [700, 900, 1200]) {
    for (const switcher of ['', tabsMarkup]) {
      const page = await open(t, workspace({ setupOnly: !switcher }), 1440, height);
      await page
        .locator('.territory-sidebar')
        .evaluate((panel, markup) => panel.insertAdjacentHTML('afterbegin', markup), switcher);
      const panel = await page.locator('.territory-sidebar').boundingBox();
      const scroll = await page.locator('.sidebar-scroll').boundingBox();
      const actions = await page.locator('.sidebar-actions').boundingBox();
      assert.equal(Math.round(actions.y + actions.height), Math.round(panel.y + panel.height));
      assert.equal(Math.round(scroll.y + scroll.height), Math.round(actions.y));
      assert.ok(actions.height < 100, `the bar was ${actions.height}px tall at ${height}px`);
      await page.close();
    }
  }
});
