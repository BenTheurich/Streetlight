import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const webRoot = fileURLToPath(new URL('../', import.meta.url));

function resolveSource(specifier, parent) {
  const target = specifier.startsWith('@/')
    ? path.join(webRoot, specifier.slice(2))
    : path.resolve(path.dirname(parent), specifier);
  const file = [target, `${target}.ts`, `${target}.tsx`].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
  if (!file) throw new Error(`Cannot resolve ${specifier} from ${parent}`);
  return file;
}

// Bundles production modules and the installed React for a browser page without a dev server.
// `stubs` maps an import specifier to the source of a CommonJS module that replaces it.
export function browserModules(entries, stubs = {}) {
  const modules = new Map();
  function add(specifier, parent) {
    if (specifier in stubs) {
      if (!modules.has(specifier)) modules.set(specifier, { code: stubs[specifier], links: {} });
      return specifier;
    }
    const local = specifier.startsWith('.') || specifier.startsWith('@/');
    const file = local
      ? resolveSource(specifier, parent)
      : createRequire(parent).resolve(specifier);
    if (modules.has(file)) return file;
    const module = { code: '', links: {} };
    modules.set(file, module);
    const source = readFileSync(file, 'utf8');
    module.code = /\.tsx?$/.test(file)
      ? ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            jsx: ts.JsxEmit.ReactJSX,
            target: ts.ScriptTarget.ES2022,
          },
        }).outputText
      : source;
    for (const [, dependency] of module.code.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
      if (!dependency.includes('.production')) module.links[dependency] = add(dependency, file);
    }
    return file;
  }
  const root = path.join(webRoot, 'package.json');
  const names = Object.fromEntries(entries.map((entry) => [entry, add(entry, root)]));
  return `{
    const process = { env: { NODE_ENV: 'development' } };
    const modules = {${[...modules]
      .map(
        ([id, { code, links }]) =>
          `${JSON.stringify(id)}: [(require, module, exports) => {${code}\n}, ${JSON.stringify(links)}]`,
      )
      .join(',')}};
    const cache = {};
    const load = (id) => {
      if (!cache[id]) {
        cache[id] = { exports: {} };
        const [run, links] = modules[id];
        run((name) => load(links[name]), cache[id], cache[id].exports);
      }
      return cache[id].exports;
    };
    const names = ${JSON.stringify(names)};
    window.fixtureRequire = (name) => load(names[name]);
  }`;
}
