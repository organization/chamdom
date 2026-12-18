'use strict';
const Module = require('node:module');
const path = require('node:path');

const suite = path.resolve(__dirname, '../third_party/suites/jsdom');
const original = path.join(suite, 'lib/api.js');
const compat = path.resolve(__dirname, '../napi/chamdom/dist/compat/jsdom.js');
const compatExports = require(compat);
const BaseJSDOM = compatExports.JSDOM;

class SuiteJSDOM extends BaseJSDOM {
  constructor(html, options = {}) {
    super(html, { allowFileUrls: true, ...options });
  }

  static fromFile(url, options = {}) {
    return BaseJSDOM.fromFile(url, { allowFileUrls: true, ...options });
  }

  static fromURL(url, options = {}) {
    return BaseJSDOM.fromURL(url, { allowFileUrls: true, ...options });
  }
}

module.exports = { ...compatExports, JSDOM: SuiteJSDOM };

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  const resolved = resolve.call(this, request, parent, ...rest);
  return resolved === original ? __filename : resolved;
};
