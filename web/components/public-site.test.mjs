import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { POST } from '../app/api/pilot-requests/route.ts';
import HowItWorksPage from '../app/how-it-works/page.tsx';
import PricingPage, { metadata as pricingMetadata } from '../app/pricing/page.tsx';
import WhyStreetlightPage from '../app/why-streetlight/page.tsx';
import { PUBLIC_RELEASE_ENABLED } from '../lib/public-site.ts';
import { PublicLanding } from './PublicLanding.tsx';

test('the release flag controls pages and trial copy while access requests remain available', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const expectedLinks = PUBLIC_RELEASE_ENABLED
    ? ['/', '/how-it-works', '/why-streetlight', '/pricing']
    : ['/', '/how-it-works'];

  for (const component of [PublicLanding, HowItWorksPage]) {
    await page.setContent(renderToStaticMarkup(createElement(component)));
    assert.deepEqual(
      await page
        .locator('header nav a')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
      expectedLinks,
    );
    assert.deepEqual(
      await page
        .locator('footer nav a:not([href^="mailto:"])')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href'))),
      expectedLinks,
    );
    assert.equal(
      await page.locator('a[href="/login"]').count(),
      component === HowItWorksPage ? 1 : 2,
    );
    assert.equal(await page.locator('dialog').count(), 1);
    const dialogDescription = await page
      .locator('dialog')
      .evaluate(
        (dialog) =>
          document.getElementById(dialog.getAttribute('aria-describedby'))?.textContent ?? '',
      );
    assert.ok(
      dialogDescription.startsWith(
        'Tell us a little about your church. We’ll review your request and email you an invitation if approved.',
      ),
    );
    for (const outcome of ['Still here', 'Taken', 'Discarded']) {
      assert.ok((await page.locator('main').textContent()).includes(outcome), outcome);
    }
    assert.equal(await page.locator('[data-pilot-open], [data-public-access-open]').count(), 2);
    assert.equal(
      /free trial|credit card|pricing/i.test(await page.locator('body').textContent()),
      PUBLIC_RELEASE_ENABLED,
    );
  }

  for (const component of [WhyStreetlightPage, PricingPage]) {
    if (PUBLIC_RELEASE_ENABLED) {
      assert.doesNotThrow(() => renderToStaticMarkup(createElement(component)));
    } else {
      assert.throws(() => renderToStaticMarkup(createElement(component)), {
        digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
      });
    }
  }
  if (!PUBLIC_RELEASE_ENABLED) assert.deepEqual(pricingMetadata, {});

  // Requests reach validation in both stages without this check writing to a database.
  const response = await POST(
    new Request('http://streetlight.test/api/pilot-requests', { method: 'POST', body: '{}' }),
  );
  assert.equal(response.status, 400);
});

test('the Home map key fades before a story card reaches it and returns on reverse scroll', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const read = (file) =>
    readFileSync(new URL(`../public/landing/${file}`, import.meta.url), 'utf8');
  await page.setContent(`<!doctype html><html lang="en"><head>
    <style>${read('spread-the-light-v2.css')}</style></head>
    <body>${renderToStaticMarkup(createElement(PublicLanding))}</body></html>`);
  await page.addScriptTag({ content: read('spread-the-light-v2.js') });

  const settleAt = (progress) =>
    page.evaluate(async (amount) => {
      const story = document.querySelector('.anchor-story');
      const key = document.querySelector('.map-key');
      const map = document.querySelector('.anchor-map');
      scrollTo({
        top: story.offsetTop + (story.offsetHeight - innerHeight) * amount,
        behavior: 'instant',
      });
      let previous;
      for (let stable = 0; stable < 10; ) {
        await new Promise(requestAnimationFrame);
        const state = `${key.style.opacity} ${map.style.transform} ${document.querySelector('.anchor-lamp').style.transform}`;
        stable = state === previous ? stable + 1 : 0;
        previous = state;
      }
      const box = key.getBoundingClientRect();
      return {
        key: Number(getComputedStyle(key).opacity),
        map: Number(getComputedStyle(map).opacity),
        touching: [...document.querySelectorAll('.anchor-light-copy > div')].some((element) => {
          const card = element.getBoundingClientRect();
          return (
            card.left < box.right &&
            card.right > box.left &&
            card.top < box.bottom &&
            card.bottom > box.top
          );
        }),
      };
    }, progress);

  for (const [width, height] of [
    [1440, 900],
    [820, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const forward = [];
    const steps = [0.78, 0.82, 0.9, 0.96, 1];
    for (const progress of steps) forward.push(await settleAt(progress));
    for (const [index, state] of forward.entries()) {
      if (state.touching) assert.equal(state.key, 0, `${width}px at ${steps[index]}`);
    }
    assert.deepEqual(forward[2], { key: 1, map: 1, touching: false }, `${width}px useful key`);
    assert.ok(
      forward.some(({ key }) => key > 0 && key < 1),
      `${width}px fades gradually`,
    );
    assert.equal(forward.at(-1).key, 0);
    const reverse = [];
    for (const progress of steps.toReversed()) reverse.push(await settleAt(progress));
    assert.deepEqual(reverse.toReversed(), forward, `${width}px reverses`);
  }

  for (const [width, reducedMotion] of [
    [320, 'no-preference'],
    [390, 'no-preference'],
    [1440, 'reduce'],
  ]) {
    await page.emulateMedia({ reducedMotion });
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await page.locator('.map-key').isVisible(), false);
    assert.equal(await page.locator('.compact-map-key').isVisible(), true);
  }
});
