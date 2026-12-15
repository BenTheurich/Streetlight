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
  await page.getByText(/If you confirm after midnight/).waitFor();

  await page.getByRole('button', { name: 'Confirm reconciliation' }).click();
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
