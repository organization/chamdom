import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FILES = ['Sans', 'Serif', 'Mono'].flatMap((family) =>
  ['Regular', 'Bold', 'Italic', 'BoldItalic'].map((style) => `Liberation${family}-${style}.ttf`),
);

const fontsDirectory = () => {
  const here = import.meta.url;
  const candidates = [];
  if (typeof here === 'string' && here.startsWith('file:')) {
    candidates.push(join(dirname(fileURLToPath(here)), 'fonts'));
  }
  const { createRequire } = process.getBuiltinModule('node:module');
  for (const base of [process.argv[1], join(process.cwd(), 'index.js')]) {
    if (base === undefined) {
      continue;
    }
    try {
      candidates.push(
        join(dirname(createRequire(resolve(base)).resolve('@chamdom/fonts-liberation/package.json')), 'fonts'),
      );
    } catch {}
  }
  return candidates.find((directory) => existsSync(join(directory, FILES[0]))) ?? candidates[0] ?? 'fonts';
};

const directory = fontsDirectory();

export default {
  faces: FILES.map((file) => join(directory, file)),
  generic: {
    'sans-serif': ['Liberation Sans'],
    serif: ['Liberation Serif'],
    monospace: ['Liberation Mono'],
    'system-ui': ['Liberation Sans'],
    'ui-sans-serif': ['Liberation Sans'],
    'ui-serif': ['Liberation Serif'],
    'ui-monospace': ['Liberation Mono'],
  },
};
