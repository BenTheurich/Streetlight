import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { OperationStatus } = await import('./OperationStatus.ts');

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
            <span>3 active · Dec 15, 2026 · Winter Saturday outreach with a longer name · 2:33 AM</span>
            <span class="streetlight-select-icon"><svg viewBox="0 0 24 24"></svg></span>
          </button>
        </section>
        <section class="reconciliation-active-section">
          <div class="reconciliation-list">
            <article class="reconciliation-card">
              <span class="reconciliation-disposition discarded">Permanently discards this packet and returns its streets for future generation.</span>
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

test('save results stay clear of the actions and put recovery below the message', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const footer = (tone, action) =>
    sidebar('').replace(
      '<div class="sidebar-actions"></div>',
      `<div class="sidebar-actions">${renderToStaticMarkup(
        createElement(OperationStatus, {
          action: action && createElement('button', { type: 'button' }, action),
          detail:
            'Streetlight could not confirm whether the reconciliation was saved. Reload the packets to check before trying again. Choices for sheets that are still active will be kept.',
          headline: 'Could not confirm reconciliation',
          tone,
        }),
      )}<div class="reviewing"><button class="secondary" type="button">Back</button>
        <button type="button">Confirm reconciliation</button></div></div>`,
    );
  for (const width of [320, 390, 1440]) {
    for (const [tone, action] of [
      ['success', null],
      ['error', 'Reload packets'],
    ]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(footer(tone, action));
      const status = await page.locator('.operation-status').boundingBox();
      const actions = await page.locator('.reviewing').boundingBox();
      const gap = actions.y - status.y - status.height;
      assert.ok(gap >= 8 && gap <= 12, `${tone} gap was ${gap}px at ${width}px`);
      if (action) {
        const copy = await page.locator('.operation-status-copy').boundingBox();
        const button = await page.getByRole('button', { name: action }).boundingBox();
        assert.ok(button.y >= copy.y + copy.height, `recovery is beside the text at ${width}px`);
        assert.ok(copy.width >= status.width - 70, `text was ${copy.width}px at ${width}px`);
        assert.ok(button.height >= 44 && button.width >= 44);
      }
      await page.close();
    }
  }
});

test('a packet code stays on one line beside or above Needs review', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const heading = `<div class="reconciliation-card-heading">
    <button class="reconciliation-focus" type="button">
      <strong>9685 MELROSE AVE, ELK GROVE 95624</strong><span>61 estimated tracts</span>
      <span class="reconciliation-packet-code">SL-20261215-73D337-001</span></button>
    <span class="reconciliation-needs-review">Needs review</span></div>`;
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.setContent(
      sidebar('').replace(
        '<article class="reconciliation-card">',
        `<article class="reconciliation-card">${heading}`,
      ),
    );
    const layout = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('.reconciliation-packet-code'));
      const code = range.getBoundingClientRect();
      const label = box('.reconciliation-needs-review');
      const focus = box('.reconciliation-focus');
      return {
        lines: range.getClientRects().length,
        inside: Math.max(code.right, label.right) <= box('.reconciliation-card-heading').right,
        beside: label.left >= focus.right,
        below: label.top >= focus.bottom,
      };
    });
    assert.equal(layout.lines, 1, `the code wraps at ${width}px`);
    assert.equal(layout.inside, true, `the heading overflows at ${width}px`);
    assert.equal(width === 320 ? layout.below : layout.beside, true, `label at ${width}px`);
    await page.close();
  }
});
