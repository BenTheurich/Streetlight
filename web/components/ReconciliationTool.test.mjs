import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const styles = ['globals.css', 'workspace.css']
  .map((file) => readFileSync(new URL(`../app/${file}`, import.meta.url), 'utf8'))
  .join('\n')
  .replace(/^@import[^\n]+\n/gm, '');
const reactDirectory = path.dirname(require.resolve('react/package.json'));
const domDirectory = path.dirname(require.resolve('react-dom/package.json'));
const schedulerDirectory = path.dirname(
  createRequire(require.resolve('react-dom')).resolve('scheduler/package.json'),
);
const source = (file) => new URL(file, import.meta.url);
// Execute the production tool and workflow in a browser without a dev server or live API.
const browserModules = {
  react: path.join(reactDirectory, 'cjs/react.development.js'),
  'react/jsx-runtime': path.join(reactDirectory, 'cjs/react-jsx-runtime.development.js'),
  'react-dom': path.join(domDirectory, 'cjs/react-dom.development.js'),
  'react-dom/client': path.join(domDirectory, 'cjs/react-dom-client.development.js'),
  scheduler: path.join(schedulerDirectory, 'cjs/scheduler.development.js'),
  ReconciliationTool: source('./ReconciliationTool.tsx'),
  './OperationStatus': source('./OperationStatus.ts'),
  './ToolViewSwitcher': source('./ToolViewSwitcher.tsx'),
  '@/lib/operation-state': source('../lib/operation-state.ts'),
  './operation-state.ts': source('../lib/operation-state.ts'),
  '@/lib/reconciliation-workflow': source('../lib/reconciliation-workflow.ts'),
  './reconciliation.ts': source('../lib/reconciliation.ts'),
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
              },
            }).outputText
          : text;
      return `${JSON.stringify(name)}: (require, module, exports) => {${code}\n}`;
    })
    .join(',')}};
  modules['./OpenReconciliationOverlay'] = (require, module) => {
    module.exports.OpenReconciliationOverlay = () => null;
  };
  modules['./StreetlightSelect'] = (require, module) => {
    module.exports.StreetlightSelect = ({ ariaLabel, onValueChange, options, ...props }) =>
      require('react').createElement('select', {
        ...props, 'aria-label': ariaLabel, onChange: (event) => onValueChange(event.target.value),
      }, options.map(({ value, label }) =>
        require('react').createElement('option', { key: value, value }, label)));
  };
  const cache = {};
  const load = (name) => {
    if (!cache[name]) {
      cache[name] = { exports: {} };
      modules[name](load, cache[name], cache[name].exports);
    }
    return cache[name].exports;
  };
  const root = load('react-dom/client').createRoot(document.getElementById('root'));
  window.show = (active) => root.render(load('react').createElement(
    load('ReconciliationTool').ReconciliationTool,
    { active, lifecycle: null, target: null, onChanged: async () => {},
      onTargetHandled() {}, onViewChange() {} },
  ));
`;

function workspace(packets) {
  const count = (status) => packets.filter((packet) => packet.status === status).length;
  const batch = {
    id: 'batch-a',
    name: 'Test batch',
    status: 'finalized',
    finalizedAt: '2026-08-20T12:00:00.000Z',
    packets,
    counts: {
      active: count('active'),
      completed: count('completed'),
      cancelled: count('cancelled'),
    },
  };
  return { asOf: '2026-08-26', defaultBatchId: batch.id, batches: [batch], batch };
}

function packet(id, status = 'active') {
  return {
    id,
    code: id,
    kind: 'street',
    status,
    estimatedTracts: 12,
    start: { address: `${id} Example Road`, position: [0, 0] },
    segments: [],
    apartment: null,
    completedOn: null,
    history: [],
  };
}

async function mount(t, initial) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  await page.setContent(`<style>${styles}</style><div id="root"></div>`);
  await page.evaluate((value) => {
    window.load = { body: value, status: 200 };
    window.save = { body: { error: 'Changed' }, status: 409 };
    window.fetch = async (_url, init) => {
      const { body, status } = init?.method ? window.save : window.load;
      return Response.json(body, { status });
    };
  }, initial);
  await page.addScriptTag({ content: browserScript });
  await page.evaluate(() => window.show(true));
  return page;
}

test('reopening Reconcile shows a batch finalized since the last visit', async (t) => {
  const page = await mount(t, { ...workspace([]), batches: [], batch: null });
  await page.getByText('No finalized packet batches yet.').waitFor();
  await page.evaluate(
    (value) => {
      window.show(false);
      window.load.body = value;
    },
    workspace([packet('1')]),
  );
  await page.evaluate(() => window.show(true));
  await page.getByText('1 Example Road').waitFor();
  await page.getByText(/Compare this list with the paper sheets on your table/).waitFor();
});

test('review warns before a discard, and a conflict reloads the current packets', async (t) => {
  const page = await mount(t, workspace([packet('1'), packet('2')]));
  const group = (id) => page.getByRole('group', { name: `Outcome for ${id} Example Road` });
  await group(1).getByRole('button', { name: 'Taken' }).click();
  await group(2).getByRole('button', { name: 'Still here' }).click();
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  await page.getByRole('button', { name: 'Confirm reconciliation' }).waitFor();
  assert.equal(await page.getByText('Discarding cannot be undone.').count(), 0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();

  await group(1).getByRole('button', { name: 'Discarded' }).click();
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  await page.getByText('Discarding cannot be undone.').waitFor();
  assert.deepEqual(await page.locator('.reconciliation-review dl > div').allInnerTexts(), [
    'Recorded as completed\n0',
    'Remaining active\n1',
    'Permanently discarded\n1',
  ]);
  await page.getByText(/If you confirm after midnight/).waitFor();

  assert.equal(await page.getByRole('button', { name: 'Confirm reconciliation' }).count(), 0);
  const confirm = page.getByRole('button', { name: 'Confirm and discard 1 packet' });
  const warning = page.locator('#reconciliation-discard-warning');
  assert.equal(
    await warning.innerText(),
    'Discarding cannot be undone. 1 packet will be permanently discarded.',
  );
  assert.equal(await confirm.getAttribute('aria-describedby'), 'reconciliation-discard-warning');
  await confirm.click();
  await page.getByRole('button', { name: 'Reload packets' }).waitFor();
  await page.evaluate(
    (value) => {
      window.load.body = value;
    },
    workspace([packet('1', 'completed'), packet('2')]),
  );
  await page.getByRole('button', { name: 'Reload packets' }).click();
  await page.getByText('Packet records reloaded').waitFor();
  assert.equal(await group(1).count(), 0);
  assert.equal(
    await group(2).getByRole('button', { name: 'Still here' }).getAttribute('aria-pressed'),
    'true',
  );
});

test('review brings its outcomes into view after a long packet list', async (t) => {
  const packets = Array.from({ length: 12 }, (_, index) => packet(String(index + 1)));
  const page = await mount(t, workspace(packets));
  await page.getByRole('button', { name: 'All taken' }).click();
  await page.evaluate(() => window.scrollTo(0, 0));
  // Click through the DOM so Playwright does not scroll the page itself.
  await page
    .getByRole('button', { name: 'Review reconciliation' })
    .evaluate((button) => button.click());
  const outcomes = page.locator('.reconciliation-review dl');
  await outcomes.waitFor();
  const { top, bottom } = await outcomes.evaluate((element) => {
    const { top, bottom } = element.getBoundingClientRect();
    return { top, bottom };
  });
  assert.ok(top >= 0 && bottom <= 900, `outcomes at ${top}–${bottom}`);
});

test('packet lists lead with the count, mark apartments, and show discarded history', async (t) => {
  const initial = workspace([
    packet('1'),
    { ...packet('2'), kind: 'apartment' },
    packet('3', 'cancelled'),
  ]);
  for (const batch of [initial.batch, initial.batches[0]]) {
    batch.name = 'Winter Saturday outreach with a much longer name';
  }
  const page = await mount(t, initial);
  const picker = page.locator('#reconciliation-batch option');
  await picker.waitFor({ state: 'attached' });
  assert.match(await picker.innerText(), /^2 active · Aug 20, 2026 · Winter Saturday outreach/);
  await page.getByText('12 estimated tracts', { exact: true }).waitFor();
  await page.getByText('12 estimated tracts · Apartment', { exact: true }).waitFor();

  await page.getByRole('button', { name: 'View history' }).click();
  await page.getByText('Discarded', { exact: true }).waitFor();
  assert.match(await picker.innerText(), /^1 record · Aug 20, 2026/);
});

test('an expired session offers sign-in without losing choices', async (t) => {
  const page = await mount(t, workspace([packet('1')]));
  await page.getByRole('button', { name: 'Taken', exact: true }).click();
  await page.evaluate(() => {
    window.load = { body: { error: 'Sign in required' }, status: 401 };
  });
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  const signIn = page.getByRole('link', { name: 'Sign in' });
  await signIn.waitFor();
  assert.equal(await signIn.getAttribute('href'), '/login');
  assert.equal(await signIn.getAttribute('target'), '_blank');
  assert.equal(
    await page.getByRole('button', { name: 'Taken', exact: true }).getAttribute('aria-pressed'),
    'true',
  );
  await page.evaluate(
    (value) => {
      window.load = { body: value, status: 200 };
    },
    workspace([packet('1')]),
  );
  await page.getByRole('button', { name: 'Try again' }).click();
  await signIn.waitFor({ state: 'detached' });
});

test('a saved reconciliation stays confirmed when the next batch cannot be loaded', async (t) => {
  const initial = workspace([packet('1')]);
  const saved = workspace([packet('1', 'completed')]);
  const next = { ...initial.batch, id: 'batch-next', packets: [packet('2')] };
  const { packets: _packets, ...summary } = next;
  const batches = [...saved.batches, summary];
  const page = await mount(t, initial);
  await page.getByRole('button', { name: 'Taken', exact: true }).click();
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  await page.getByRole('button', { name: 'Confirm reconciliation' }).waitFor();
  await page.evaluate(
    (body) => {
      window.save = { body, status: 200 };
      window.load = { body: { error: 'Unavailable' }, status: 500 };
    },
    { ...saved, batches },
  );
  await page.getByRole('button', { name: 'Confirm reconciliation' }).click();
  await page.getByText('Reconciliation saved').waitFor();
  await page.getByText('Packet batches could not be loaded').waitFor();

  await page.evaluate(
    (body) => {
      window.load = { body, status: 200 };
    },
    { ...saved, batches, batch: next },
  );
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('2 Example Road').waitFor();
  assert.equal(await page.getByText('Reconciliation saved').count(), 1);
});

test('undo reports success after its packet leaves history', async (t) => {
  const page = await mount(t, workspace([packet('1', 'completed'), packet('2', 'completed')]));
  page.on('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'View history' }).click();
  await page.getByRole('button', { name: 'Edit date' }).first().click();
  await page.evaluate(
    (body) => {
      window.save = { body, status: 200 };
    },
    workspace([packet('1'), packet('2', 'completed')]),
  );
  await page.getByRole('button', { name: 'Undo completion' }).click();
  await page.getByText('Packet completion was undone.').waitFor();
  assert.equal(await page.getByText('1 Example Road').count(), 0);
  assert.equal(await page.getByText('2 Example Road').count(), 1);

  await page.getByRole('button', { name: 'Back to reconciliation' }).click();
  await page.getByText('1 Example Road').waitFor();
  assert.equal(await page.getByText('Packet completion was undone.').count(), 1);
});

const focusedText = (page) => page.evaluate(() => document.activeElement.textContent.trim());

test('entering review focuses its heading and Back returns focus to Review', async (t) => {
  const packets = Array.from({ length: 12 }, (_, index) => packet(String(index + 1)));
  const page = await mount(t, workspace(packets));
  await page.getByRole('button', { name: 'All taken' }).click();
  const review = page.getByRole('button', { name: 'Review reconciliation' });
  for (const _round of [1, 2]) {
    await review.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.tagName === 'H2');
    assert.equal(await focusedText(page), 'Review reconciliation');
    // A second Enter must not confirm the permanent change.
    await page.keyboard.press('Enter');
    assert.equal(await page.getByText('Reconciliation was not saved').count(), 0);
    await page.keyboard.press('Tab');
    assert.equal(await focusedText(page), 'Back');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.tagName === 'BUTTON');
    assert.equal(await focusedText(page), 'Review reconciliation');
    assert.equal(await page.locator('.reconciliation-review').count(), 0);
  }
});

test('a review that opens or closes around a hidden tab leaves focus where it is', async (t) => {
  const packets = Array.from({ length: 12 }, (_, index) => packet(String(index + 1)));
  const page = await mount(t, workspace(packets));
  await page.getByRole('button', { name: 'All taken' }).click();
  await page.evaluate(() => {
    const other = document.createElement('button');
    other.id = 'other-tab';
    other.textContent = 'Other tab';
    other.style.position = 'fixed';
    document.body.append(other);
    const load = window.fetch;
    window.fetch = (...request) =>
      new Promise((resolve) => {
        window.finishCheck = () => resolve(load(...request));
      });
  });
  await page
    .getByRole('button', { name: 'Review reconciliation' })
    .evaluate((button) => button.click());
  await page.waitForFunction(() => window.finishCheck);
  await page.evaluate(() => {
    document.querySelector('#other-tab').focus();
    window.show(false);
    window.finishCheck();
    window.finishCheck = null;
  });
  await page.locator('.reconciliation-review').waitFor({ state: 'attached' });

  // Returning starts another check, so Review is disabled when Back is pressed.
  await page.evaluate(() => window.show(true));
  await page.waitForFunction(() => window.finishCheck);
  assert.equal(await focusedText(page), 'Other tab');
  const top = await page
    .locator('.reconciliation-review')
    .evaluate((element) => element.getBoundingClientRect().top);
  assert.ok(top >= 0 && top < 900, `review at ${top}`);

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  assert.equal(
    await page.getByRole('button', { name: 'Checking packets…' }).getAttribute('disabled'),
    '',
  );
  await page.evaluate(() => window.finishCheck());
  await page.waitForFunction(() => document.activeElement.tagName === 'BUTTON');
  assert.equal(await focusedText(page), 'Review reconciliation');
});

test('an unconfirmed save predicts nothing until the packets are reloaded', async (t) => {
  const page = await mount(t, workspace([packet('1'), packet('2')]));
  const group = (id) => page.getByRole('group', { name: `Outcome for ${id} Example Road` });
  await group(1).getByRole('button', { name: 'Discarded' }).click();
  await group(2).getByRole('button', { name: 'Taken' }).click();
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  const confirm = page.getByRole('button', { name: 'Confirm and discard 1 packet' });
  await confirm.waitFor();
  await page.evaluate(() => {
    const load = window.fetch;
    window.fetch = async (url, init) => {
      if (init?.method) throw new TypeError('Connection lost');
      return load(url, init);
    };
  });
  await confirm.click();
  await page.getByText('Could not confirm reconciliation').waitFor();

  assert.equal(await page.getByText('Discarding cannot be undone.').count(), 0);
  assert.equal(await page.getByRole('button', { name: /discard 1 packet/ }).count(), 0);
  assert.equal(await page.getByText(/If you confirm after midnight/).count(), 0);
  assert.deepEqual(await page.locator('.reconciliation-review dl > div').allInnerTexts(), [
    'Chosen as taken\n1',
    'Chosen as still here\n0',
    'Chosen as discarded\n1',
  ]);
  const neutral = page.getByRole('button', { name: 'Confirm reconciliation' });
  assert.equal(await neutral.isDisabled(), true);
  assert.equal(await neutral.getAttribute('class'), 'secondary');
  assert.equal(await neutral.getAttribute('aria-describedby'), null);

  // Nothing was saved, so both choices survive and can be reviewed again.
  await page.getByRole('button', { name: 'Reload packets' }).click();
  await page.getByText('Packet records reloaded').waitFor();
  for (const [id, name] of [
    [1, 'Discarded'],
    [2, 'Taken'],
  ]) {
    assert.equal(
      await group(id).getByRole('button', { name }).getAttribute('aria-pressed'),
      'true',
    );
  }
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  await confirm.waitFor();
  await page.getByText('Discarding cannot be undone.').waitFor();
});

test('a rejected save that can be retried still warns before discarding', async (t) => {
  const page = await mount(t, workspace([packet('1')]));
  await page.getByRole('button', { name: 'Discarded', exact: true }).click();
  await page.getByRole('button', { name: 'Review reconciliation' }).click();
  await page.evaluate(() => {
    window.save = { body: { error: 'Choices were rejected' }, status: 422 };
  });
  await page.getByRole('button', { name: 'Confirm and discard 1 packet' }).click();
  const retry = page.getByRole('button', { name: 'Try again and discard 1 packet' });
  await retry.waitFor();
  assert.equal(await retry.isEnabled(), true);
  await page.getByText('Discarding cannot be undone.').waitFor();
});
