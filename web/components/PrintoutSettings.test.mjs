import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { browserModules } from '../test/browser-modules.mjs';

const script = browserModules(['react', 'react-dom/client', '@/components/PrintoutSettings']);

test('the saved message follows the current save and clears on the next change', async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: script });
  await page.evaluate(() => {
    const { createElement, useState } = window.fixtureRequire('react');
    const { PrintoutSettings } = window.fixtureRequire('@/components/PrintoutSettings');
    window.fetch = (_url, init) =>
      new Promise((resolve) => {
        window.finishSave = (error) =>
          resolve(error ? Response.json({ error }, { status: 500 }) : new Response(init.body));
      });
    const noop = () => {};
    function App() {
      const [active, setActive] = useState(true);
      const [settings, setSettings] = useState({ message: 'First', reference: '' });
      window.setActive = setActive;
      return createElement(PrintoutSettings, {
        active,
        onDirtyChange: noop,
        onDiscardAndLeave: noop,
        onSaveAndLeave: noop,
        onSaved: setSettings,
        onStay: noop,
        onViewChange: noop,
        pendingLeave: false,
        settings,
      });
    }
    window
      .fixtureRequire('react-dom/client')
      .createRoot(document.querySelector('#root'))
      .render(createElement(App));
  });
  const message = page.getByRole('textbox', { name: 'Message' });
  const submit = page.getByRole('button', { name: 'Save changes' });
  const saved = page.getByRole('status').filter({ hasText: 'Printout settings saved' });
  const finish = async (error) => {
    await page.waitForFunction(() => window.finishSave);
    await page.evaluate((error) => {
      window.finishSave(error);
      window.finishSave = null;
    }, error);
  };

  await message.fill('Second');
  await submit.click();
  await page.waitForFunction(() => window.finishSave);
  assert.equal(await saved.count(), 0);
  // The saved values replace the fields, so an edit made during the save would be lost.
  assert.equal(await message.isEditable(), false);
  await finish();
  await saved.waitFor();
  assert.equal(await message.inputValue(), 'Second');
  assert.equal(await submit.count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Cancel' }).count(), 0);

  await message.fill('Third');
  await submit.waitFor();
  assert.equal(await saved.count(), 0);
  await submit.click();
  await finish('Could not save right now');
  await page.getByRole('alert').filter({ hasText: 'Could not save right now' }).waitFor();
  assert.equal(await saved.count(), 0);
  assert.equal(await message.inputValue(), 'Third');

  await submit.click();
  await finish();
  await saved.waitFor();
  await page.evaluate(() => window.setActive(false));
  await page.locator('aside').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.setActive(true));
  await message.waitFor();
  assert.equal(await saved.count(), 0);
  assert.equal(await page.locator('.sidebar-actions').count(), 0);
});
