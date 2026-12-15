import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChurchOnboarding } from './ChurchOnboarding.tsx';

const styles = ['globals.css', 'workspace.css']
  .map((file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/^@import[^\n]+\n/gm, '');

function luminance(color) {
  const [red, green, blue] = color
    .match(/[\d.]+/g)
    .slice(0, 3)
    .map((channel) => Number(channel) / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(left, right) {
  const [dark, light] = [luminance(left), luminance(right)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

test('onboarding submit and error text stay readable on the dark page', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  await page.setContent(
    `<style>${styles} button { transition: none !important; }</style>${renderToStaticMarkup(
      createElement(ChurchOnboarding, {
        churchName: 'Example Church',
        initialTimeZone: 'America/Los_Angeles',
        mapsApiKey: '',
        timeZones: ['America/Los_Angeles'],
      }),
    )}`,
  );
  const submit = page.getByRole('button', { name: 'Continue to Region Setup' });
  const colors = () =>
    submit.evaluate((element) => {
      const { backgroundColor, color } = getComputedStyle(element);
      return [backgroundColor, color];
    });
  assert.ok(contrast(...(await colors())) >= 4.5);
  await submit.hover();
  const hovered = await colors();
  assert.ok(contrast(...hovered) >= 4.5, `hovered submit colors were ${hovered.join(' on ')}`);

  const error = await submit.evaluate((element) => {
    const message = document.createElement('p');
    message.className = 'field-error';
    message.textContent = 'Could not resolve that church address';
    element.before(message);
    const { color, fontSize } = getComputedStyle(message);
    return { color, fontSize: Number.parseFloat(fontSize) };
  });
  // #4a3f2f is lighter than the brightest point of the page's amber glow.
  assert.ok(contrast(error.color, 'rgb(74, 63, 47)') >= 4.5, `error color was ${error.color}`);
  assert.ok(error.fontSize >= 13, `error text was ${error.fontSize}px`);
});
