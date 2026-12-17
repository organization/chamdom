'use strict';
const Module = require('node:module');
const path = require('node:path');

const suite = path.resolve(__dirname, '../third_party/suites/jsdom');
const original = path.join(suite, 'lib/api.js');
const compat = path.resolve(__dirname, '../napi/chamdom/dist/compat/jsdom.js');

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  const resolved = resolve.call(this, request, parent, ...rest);
  return resolved === original ? compat : resolved;
};
