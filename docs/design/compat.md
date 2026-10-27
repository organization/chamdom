# Compatibility modules and resource loading

## Modules

The `chamdom` package provides these compatibility subpath exports:

- `chamdom/compat/jsdom` exports `JSDOM`, `VirtualConsole`, `CookieJar`, `requestInterceptor` and `toughCookie`. `CookieJar` extends tough-cookie's jar in loose mode. tough-cookie is an optional peer dependency that only this module needs.
- `chamdom/compat/linkedom` exports `parseHTML(html, globals)`, `DOMParser`, `toJSON` and `parseJSON` (linkedom's JSON tree format). Every window it creates gets `Node.prototype.toString` (`outerHTML` for elements, serialized markup for documents) and `toJSON`.
- `chamdom/compat/happy-dom` exports `Window`, `GlobalWindow` and `GlobalRegistrator`. Each window has a `happyDOM` object with `close`, `abort`, `waitUntilComplete` and `setURL`. `GlobalRegistrator` copies the window's properties onto `globalThis`, binds methods and getters to the window, and restores the previous values on `unregister`.

## How they are checked

Each library's own tests run against the compat module through a hook in `suites/`:

- `suites/jsdom-api.cjs` redirects jsdom's `lib/api.js` to the compat module. jsdom's `test/api` runs with mocha from `third_party/suites/jsdom`.
- `suites/linkedom.cjs` replaces linkedom's assert helper with one that counts results instead of exiting on the first failure. Each test file runs on its own.
- `suites/happy-dom.mjs` maps `lib/GlobalRegistrator.js` to the compat module and strips angle-bracket type casts so Node can run the TypeScript test.

## Results

Recorded on 2026-10-27:

| Suite                         | Passed        | Failed         | Notes                     |
| ----------------------------- | ------------- | -------------- | ------------------------- |
| jsdom `test/api`              | 574           | 60             |                           |
| linkedom                      | 96 assertions | 114 assertions | 19 of 41 files stop early |
| happy-dom `GlobalRegistrator` | 4             | 5              |                           |

## Resource loading options

`createWindow` takes these options for loading resources and configuring the document:

| Option                                | What it does                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadResource(url)`                   | Returns the text of a script, stylesheet or frame synchronously, or `null`.                                                                                                                                                                                                                                      |
| `loadBinary(url)`                     | Returns bytes for images, fonts, `fetch` and XMLHttpRequest synchronously, or `null`.                                                                                                                                                                                                                            |
| `fetchResource(url, element, signal)` | Returns a promise for the bytes or `null`. When set, parser-blocking scripts pause the parser until they arrive; defer and async scripts, stylesheets, images and iframes load in the background; the window's `load` event waits for them. `signal` aborts when the window closes or `window.stop()` is called. |
| `loadSubresources`                    | `false` turns off loading of external scripts, stylesheets, images and frames, and no `load` or `error` events fire. The jsdom module sets it when no `resources` option is given, as jsdom does.                                                                                                                |
| `cookies`                             | A store with `get(url)` and `set(url, value)`, used by `document.cookie` and XMLHttpRequest.                                                                                                                                                                                                                     |
| `onError`                             | Receives uncaught script errors instead of the console.                                                                                                                                                                                                                                                          |
| `contentType`                         | An XML type parses the input as XML.                                                                                                                                                                                                                                                                             |
| `storageQuota`                        | Limit for `localStorage` and `sessionStorage` in UTF-16 code units, 5,000,000 by default.                                                                                                                                                                                                                        |
| `visual`                              | `false` hides `requestAnimationFrame` and reports the document as hidden. Frames inherit it.                                                                                                                                                                                                                     |
| `urlOnlyNavigation`                   | Setting `location` to another document only changes the URL and history. The happy-dom module uses it.                                                                                                                                                                                                           |
| `html`                                | Also accepts bytes. The encoding comes from the BOM, the content type's charset, a meta charset or the XML declaration, and `document.characterSet` reports it.                                                                                                                                                  |

## XMLHttpRequest

- `data:` and `blob:` URLs are decoded directly.
- When the window has a binary loader, other URLs go through it.
- `file:` URLs are read from disk.
- `http:` and `https:` URLs use Node's `fetch`, so mocking libraries that patch `fetch` see them.
- Synchronous requests run the fetch in a short-lived child process, as jsdom does, so a synchronous request to a server in the same process blocks.

## Known gaps

- jsdom: most remaining failures are interceptor tests that depend on undici dispatcher internals. `nodeLocation` returns `undefined` because the parser keeps no source locations. CSS parse errors are not reported as `jsdomError` events. The HTTP/2 tests fail.
- linkedom: most failing files require linkedom's internal modules or rely on linkedom-only behavior, such as `document.createDocumentType`, parsing without implied `html`, `head` and `body`, and details of its JSON format.
- happy-dom: one test expects a computed color of `'green'` where chamdom and browsers return `'rgb(0, 128, 0)'`. That test never unregisters, so the four tests after it fail.
