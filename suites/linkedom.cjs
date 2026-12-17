'use strict';
const Module = require('node:module');
const path = require('node:path');

const suite = path.resolve(__dirname, '../third_party/suites/linkedom');
const compat = path.resolve(__dirname, '../napi/chamdom/dist/compat/linkedom.js');
const counts = { passed: 0, failed: 0 };

global[Symbol.for('linkedom')] = require(compat);

const assertPath = path.join(suite, 'test/assert.js');
const assertModule = new Module(assertPath);
assertModule.filename = assertPath;
assertModule.loaded = true;
assertModule.exports = {
  for:
    (name) =>
    (actual, expected, message = '') => {
      if (Object.is(actual, expected)) {
        counts.passed++;
      } else {
        counts.failed++;
        console.error(`${name}: ${message} expected ${String(expected)} got ${String(actual)}`);
      }
    },
};
require.cache[assertPath] = assertModule;

process.on('exit', (code) => {
  console.log(JSON.stringify({ code, passed: counts.passed, failed: counts.failed }));
});
