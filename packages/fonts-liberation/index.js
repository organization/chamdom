import { fileURLToPath } from 'node:url'

const STYLES = ['Regular', 'Bold', 'Italic', 'BoldItalic']

export default {
  faces: ['Sans', 'Serif', 'Mono'].flatMap((family) =>
    STYLES.map((style) => fileURLToPath(new URL(`./fonts/Liberation${family}-${style}.ttf`, import.meta.url))),
  ),
  generic: {
    'sans-serif': ['Liberation Sans'],
    serif: ['Liberation Serif'],
    monospace: ['Liberation Mono'],
    'system-ui': ['Liberation Sans'],
    'ui-sans-serif': ['Liberation Sans'],
    'ui-serif': ['Liberation Serif'],
    'ui-monospace': ['Liberation Mono'],
  },
}
