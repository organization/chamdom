import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: 'src-js/index.ts',
    'environments/vitest': 'src-js/environments/vitest.ts',
    'environments/jest': 'src-js/environments/jest.ts',
    'compat/happy-dom': 'src-js/compat/happy-dom.ts',
    'compat/jsdom': 'src-js/compat/jsdom.ts',
    'compat/linkedom': 'src-js/compat/linkedom.ts',
    'impl/accessibility': 'src-js/impl/accessibility.ts',
    'impl/trusted-input': 'src-js/impl/trusted-input.ts',
    'impl/focus': 'src-js/impl/focus.ts',
    'impl/geometry': 'src-js/impl/geometry.ts',
  },
  format: ['esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2024',
  platform: 'node',
  outDir: 'dist',
  fixedExtension: false,
});
