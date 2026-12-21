# WebSocket

## Context

- `window.WebSocket` and `CloseEvent` are generated from the `websockets` IDL in `@webref/idl`, like the other interfaces.
- `napi/chamdom/src-js/impl/websocket.ts` implements the interface. `napi/chamdom/src/websocket.rs` runs the protocol with the `tungstenite` crate.
- Windows from `createWindow` and from `chamdom/compat/jsdom` both have it.

## What Rust does (through tungstenite)

- Makes the handshake request headers: `Connection`, `Upgrade`, `Sec-WebSocket-Version`, a random `Sec-WebSocket-Key`, and `Sec-WebSocket-Protocol`.
- Checks the handshake response: status 101, `Upgrade: websocket`, `Connection: Upgrade`, the `Sec-WebSocket-Accept` value, and that the chosen subprotocol is one that was requested (and that one was chosen if any were requested).
- chamdom adds one check tungstenite leaves out: the response must not name an extension in `Sec-WebSocket-Extensions`, because chamdom offers none.
- Encodes and masks outgoing frames, decodes incoming frames, joins fragments, checks that text messages are valid UTF-8, answers pings with pongs, and tracks the closing handshake.
- tungstenite's default limits of 64 MiB for a message and 16 MiB for a frame are raised to Chrome's: a frame may be at most 2^31 - 1 bytes and a message at most 2^32 - 1 bytes. A frame header that claims more fails the connection instead of reserving that much memory.
- Does no I/O. tungstenite is written for a blocking stream, so chamdom gives it an in-memory stream (`Pipe`) whose `read` returns `WouldBlock` when its buffer is empty and whose `write` appends to a buffer. JS passes in the bytes that arrived and gets back the complete messages, the bytes to write, the peer's Close frame if one arrived, and a flag when the peer broke the protocol.
- Binding functions: `webSocketConnect(url, protocols)` returns a handle and the request headers. `webSocketUpgrade(handle, status, headers)` returns the chosen subprotocol, or null when the handshake fails. `webSocketReceive(handle, chunk)`, `webSocketSend(handle, data)` and `webSocketClose(handle, code, reason)` return bytes to write. `webSocketRelease(handle)` drops the state.
- Connections are numeric handles in a thread-local map, as canvases are, not napi classes: on the wasm build `src-js/native.ts` wraps every binding function, and a wrapped class could not be constructed.

## What JavaScript does

- Runs the checks the WebSockets standard puts in the constructor and methods, throwing `DOMException`: URL parsing against the document base URL, `http`/`https` to `ws`/`wss`, no fragment, subprotocols that are valid tokens and not repeated (compared without case), close code 1000 or 3000 to 4999, close reason at most 123 bytes of UTF-8, and `send` before the connection opens.
- Manages `readyState`, `bufferedAmount` (grows on `send`, shrinks when the socket has taken the bytes), `binaryType`, and the `open`, `message`, `error` and `close` events, fired from queued tasks.
- Rejects requests that Fetch blocks: bad ports (the list moved from `compat/jsdom-resources.ts` to `redirects.ts`), and `ws:` from an `https:` document unless the host is potentially trustworthy (`localhost`, `*.localhost`, `127.0.0.0/8` or `[::1]`; mixed content). These fail the connection with `error` and `close`.
- Sets the `Origin` header from the document origin, adds `Authorization: Basic` when the URL has credentials, adds the `Cookie` header from the window's cookie store, and stores the `Set-Cookie` headers of the handshake response there.
- Runs handshakes to the same host and port one at a time, as RFC 6455 section 4.1 requires.
- Reads `Blob` data asynchronously, queuing sends behind a pending `Blob` to keep the order.
- Destroys the window's sockets in `closeWindow`.

## The HTTP upgrade

- JS carries the HTTP upgrade request, because the jsdom module has to send it through an undici dispatcher. Rust gives JS the request headers and gets back the response status and headers.
- `web_socket_upgrade` writes that status and those headers back out as an HTTP response head and feeds it to tungstenite's client handshake, so the response checks are tungstenite's own code. The request bytes that tungstenite serialized are thrown away, since JS sent the request.
- `createWindow` uses `node:http` or `node:https` `request()` with the upgrade headers. The `upgrade` event hands over the socket.
- A window option `openSocket(url, headers, signal)` replaces that. It resolves to `{ status, headers, socket }`, with `socket: null` when the server did not switch protocols.
- In the jsdom module, `openSocket` dispatches `{ upgrade: 'websocket' }` through the same chain as every other request (user interceptors, then the base dispatcher), and takes the socket from `onRequestUpgrade`. undici writes `Connection` and `Upgrade` itself and rejects them as headers, so they are left out. Dispatchers from the older `undici.globalDispatcher.1` slot call `onUpgrade` instead, which is mapped. A redirect response to an upgrade request is not followed. A `Response` returned by `requestInterceptor` is not a 101, so the connection fails.
- Checked by hand on Node 22.13.0 (undici 6.21.0), 24.12.0 (undici 7.16.0) and 26.13.0 (undici 8.12.2).

## Who owns the socket

- JS owns the socket in both cases, and Node's event loop does the I/O. Rust is only called with bytes that are already in memory, so no call blocks on the network.
- Reasons not to open the socket in Rust for `createWindow`:
  - The jsdom path needs the JS socket anyway. A Rust socket would be a second I/O path for the same protocol code.
  - It would add an async runtime and a TLS library to the addon. TLS trust would then differ from Node's (`NODE_EXTRA_CA_CERTS`, system CA settings), and a `dns.lookup` hook such as `wpt/hosts.ts` would not apply.
  - `wasm32-wasip1-threads` cannot open sockets, so the wasm build would have no WebSocket.
- With JS sockets nothing is cfg-gated: the wasm build has the same WebSocket. Checked with `NAPI_RS_FORCE_WASI=error`. The `.wasm` grew from 10,487,587 to 10,618,896 bytes and the macOS arm64 addon from 11,760,112 to 11,892,496 bytes.

## Crates

Looked up on crates.io on 2026-11-15.

| Crate               | Version  | License           | Outcome                                                          |
| ------------------- | -------- | ----------------- | ---------------------------------------------------------------- |
| tungstenite         | 0.30.0   | MIT OR Apache-2.0 | Chosen (`default-features = false`, `handshake` feature)         |
| shiguredo_websocket | 2026.3.0 | Apache-2.0        | Rejected (depends on `aws-lc-rs` for SHA-1, which builds C code) |
| soketto             | 0.8.1    | Apache-2.0 OR MIT | Rejected (async API over `futures` I/O traits)                   |
| yawc                | 0.5.0    | MPL-2.0           | Rejected (depends on tokio)                                      |
| tokio-websockets    | 0.13.3   | MIT               | Rejected (depends on tokio)                                      |
| fastwebsockets      | 0.10.0   | Apache-2.0        | Rejected (depends on tokio)                                      |
| ratchet_rs          | 1.2.1    | Apache-2.0        | Rejected (async API)                                             |
| websocket-sans-io   | 0.1.0    | MIT OR Apache-2.0 | Rejected (only encodes and decodes frames)                       |
| embedded-websocket  | 0.9.5    | MIT OR Apache-2.0 | Rejected (`no_std` frame encoder and decoder only)               |

- `tungstenite` 0.30.0 was released on 2026-07-11 and has 402 million downloads. Its dependencies in this configuration (`bytes`, `data-encoding`, `http`, `httparse`, `log`, `rand`, `sha1`, `thiserror`) are pure Rust and MIT or Apache-2.0, so the wasm build still links without a C compiler. It has no permessage-deflate: the pull request that adds it (`snapview/tungstenite-rs#426`) was still open on 2026-11-15.
- `shiguredo_websocket` is written as a sans-I/O library and has permessage-deflate. Its first release is 2026.1.0, and it has 11 thousand downloads. Using `aws-lc-rs` would end the wasm build's "no C compiler" property.
- `soketto` had its last release on 2024-12-02 and has permessage-deflate through `flate2`.
- `websocket-sans-io` had its last release on 2023-11-15. Its documentation leaves message assembly, pings, masking and Close frames to the caller.

## Not supported

- permessage-deflate. No extension is offered, and `extensions` is always the empty string.
- WebSocket over HTTP/2, `WebSocketStream`, and the constructor's options bag.
- When the peer breaks the protocol, chamdom closes the TCP connection without sending a Close frame.
- There is no timeout for a closing handshake that the server never answers. The socket stays open until the server closes it or the window is closed.
- The `Connection` response header must be exactly `Upgrade` (any case). tungstenite does not accept a list such as `keep-alive, Upgrade`.
