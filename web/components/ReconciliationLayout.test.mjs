import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';

const styles = ['globals.css', 'workspace.css']
  .map((file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/^@import[^\n]+\n/gm, '');

const sidebar = (heading) => `
  <!doctype html>
  <style>${styles}</style>
  <main class="territory-workspace">
    <section class="map-panel"></section>
    <aside class="territory-sidebar reconciliation-sidebar tool-sidebar">
      <div></div>
      <div class="sidebar-scroll">
        <section class="coverage-field reconciliation-batch-picker">
          ${heading}
          <button class="streetlight-select-trigger" type="button">
            <span>Winter Saturday outreach with a longer name · Dec 15, 2026, 2:33 AM · 3 active</span>
            <span class="streetlight-select-icon"><svg viewBox="0 0 24 24"></svg></span>
          </button>
        </section>
        <section class="reconciliation-active-section">
          <div class="reconciliation-list">
            <article class="reconciliation-card">
              <span class="reconciliation-disposition discarded">Cancels this packet and returns its streets for future generation.</span>
            </article>
          </div>
        </section>
      </div>
      <div class="sidebar-actions"></div>
    </aside>
  </main>`;

const views = {
  Reconcile: sidebar(`
    <div class="reconciliation-batch-label-row">
      <label class="reconciliation-active-picker-heading">Active sheets</label>
      <button class="reconciliation-history-link" type="button">View history</button>
    </div>`),
  History: sidebar(''),
};

test('long batch names and packet outcomes stay inside the Reconcile panel', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  for (const [view, markup] of Object.entries(views)) {
    for (const width of [320, 390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(markup);
      const overflowing = await page.evaluate(() =>
        [
          document.documentElement,
          ...document.querySelectorAll('.sidebar-scroll, .reconciliation-list'),
        ]
          .filter((element) => element.scrollWidth > element.clientWidth)
          .map((element) => element.className || element.tagName),
      );
      assert.deepEqual(overflowing, [], `${view} at ${width}px`);
      await page.close();
    }
  }
});
