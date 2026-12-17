import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const compat = new URL('../napi/chamdom/dist/compat/happy-dom.js', import.meta.url).href;
const shim = `data:text/javascript,export { GlobalRegistrator as default } from ${JSON.stringify(compat)}`;

registerHooks({
  resolve(specifier, context, next) {
    return specifier.endsWith('/lib/GlobalRegistrator.js')
      ? { url: shim, shortCircuit: true }
      : next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('.test.ts')) {
      return next(url, context);
    }
    const source = readFileSync(new URL(url), 'utf8').replaceAll('<any>', '');
    return { format: 'module-typescript', source, shortCircuit: true };
  },
});
