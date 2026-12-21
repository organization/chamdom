use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::mem;

use napi::Either;
use napi::bindgen_prelude::Uint8Array;
use napi_derive::napi;
use tungstenite::client::{ClientRequestBuilder, IntoClientRequest};
use tungstenite::handshake::client::ClientHandshake;
use tungstenite::handshake::{HandshakeError, MidHandshake};
use tungstenite::http::Uri;
use tungstenite::http::header::{HOST, SEC_WEBSOCKET_EXTENSIONS, SEC_WEBSOCKET_PROTOCOL};
use tungstenite::protocol::{CloseFrame, WebSocket, WebSocketConfig};
use tungstenite::{Error, Message};

const MAX_FRAME_SIZE: usize = i32::MAX as usize;
const MAX_MESSAGE_SIZE: usize = u32::MAX as usize;

const NO_STATUS_RECEIVED: u16 = 1005;

#[derive(Default)]
struct Pipe {
    input: VecDeque<u8>,
    output: Vec<u8>,
}

impl Read for Pipe {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.input.is_empty() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        self.input.read(buffer)
    }
}

impl Write for Pipe {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.output.extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

enum Connection {
    Opening(MidHandshake<ClientHandshake<Pipe>>),
    Open(WebSocket<Pipe>),
}

#[derive(Default)]
struct Connections {
    last: u32,
    open: HashMap<u32, Connection>,
}

thread_local! {
    static CONNECTIONS: RefCell<Connections> = RefCell::default();
}

fn with_open<R>(handle: u32, f: impl FnOnce(&mut WebSocket<Pipe>) -> R) -> Option<R> {
    CONNECTIONS.with_borrow_mut(|connections| match connections.open.get_mut(&handle) {
        Some(Connection::Open(socket)) => Some(f(socket)),
        _ => None,
    })
}

fn drain(socket: &mut WebSocket<Pipe>) -> Uint8Array {
    let _ = socket.flush();
    Uint8Array::new(mem::take(&mut socket.get_mut().output))
}

#[napi(object)]
pub struct WebSocketRequest {
    pub handle: u32,
    pub headers: Vec<Vec<String>>,
}

#[napi(object)]
pub struct WebSocketClose {
    pub code: u16,
    pub reason: String,
}

#[napi(object)]
pub struct WebSocketProgress {
    pub messages: Vec<Either<String, Uint8Array>>,
    pub output: Uint8Array,
    pub close: Option<WebSocketClose>,
    pub failed: bool,
}

#[napi(catch_unwind)]
pub fn web_socket_connect(url: String, protocols: Vec<String>) -> Option<WebSocketRequest> {
    let request = protocols
        .into_iter()
        .fold(
            ClientRequestBuilder::new(url.parse::<Uri>().ok()?),
            ClientRequestBuilder::with_sub_protocol,
        )
        .into_client_request()
        .ok()?;
    let headers = request
        .headers()
        .iter()
        .filter(|(name, _)| *name != HOST)
        .map(|(name, value)| Some(vec![name.to_string(), value.to_str().ok()?.to_owned()]))
        .collect::<Option<_>>()?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_SIZE))
        .max_frame_size(Some(MAX_FRAME_SIZE));
    let started = ClientHandshake::start(Pipe::default(), request, Some(config)).ok()?;
    let Err(HandshakeError::Interrupted(mut handshake)) = started.handshake() else {
        return None;
    };
    handshake.get_mut().get_mut().output.clear();
    CONNECTIONS.with_borrow_mut(|connections| {
        connections.last += 1;
        let handle = connections.last;
        connections
            .open
            .insert(handle, Connection::Opening(handshake));
        Some(WebSocketRequest { handle, headers })
    })
}

#[napi(catch_unwind)]
pub fn web_socket_upgrade(handle: u32, status: u16, headers: Vec<Vec<String>>) -> Option<String> {
    let Some(Connection::Opening(mut handshake)) =
        CONNECTIONS.with_borrow_mut(|connections| connections.open.remove(&handle))
    else {
        return None;
    };
    let mut head = format!("HTTP/1.1 {status} \r\n");
    for header in &headers {
        if let [name, value] = header.as_slice() {
            head.push_str(name);
            head.push_str(": ");
            head.push_str(value);
            head.push_str("\r\n");
        }
    }
    head.push_str("\r\n");
    handshake.get_mut().get_mut().input.extend(head.bytes());
    let (socket, response) = handshake.handshake().ok()?;
    let headers = response.headers();
    if headers
        .get(SEC_WEBSOCKET_EXTENSIONS)
        .is_some_and(|extensions| !extensions.is_empty())
    {
        return None;
    }
    let protocol = match headers.get(SEC_WEBSOCKET_PROTOCOL) {
        Some(protocol) => protocol.to_str().ok()?.to_owned(),
        None => String::new(),
    };
    CONNECTIONS.with_borrow_mut(|connections| {
        connections.open.insert(handle, Connection::Open(socket));
    });
    Some(protocol)
}

#[napi(catch_unwind)]
pub fn web_socket_receive(handle: u32, chunk: Uint8Array) -> Option<WebSocketProgress> {
    with_open(handle, |socket| {
        socket.get_mut().input.extend(chunk.iter());
        let mut messages = Vec::new();
        let mut close = None;
        let mut failed = false;
        loop {
            match socket.read() {
                Ok(Message::Text(text)) => messages.push(Either::A(text.as_str().to_owned())),
                Ok(Message::Binary(data)) => {
                    messages.push(Either::B(Uint8Array::new(data.into())));
                }
                Ok(Message::Close(frame)) => {
                    close = Some(frame.map_or_else(
                        || WebSocketClose {
                            code: NO_STATUS_RECEIVED,
                            reason: String::new(),
                        },
                        |frame| WebSocketClose {
                            code: frame.code.into(),
                            reason: frame.reason.as_str().to_owned(),
                        },
                    ));
                    break;
                }
                Ok(_) => {}
                Err(Error::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(_) => {
                    failed = true;
                    break;
                }
            }
        }
        WebSocketProgress {
            messages,
            output: drain(socket),
            close,
            failed,
        }
    })
}

#[napi(catch_unwind)]
pub fn web_socket_send(handle: u32, data: Either<String, Uint8Array>) -> Option<Uint8Array> {
    with_open(handle, |socket| {
        let _ = socket.write(match data {
            Either::A(text) => Message::text(text),
            Either::B(bytes) => Message::binary(bytes.to_vec()),
        });
        drain(socket)
    })
}

#[napi(catch_unwind)]
pub fn web_socket_close(handle: u32, code: Option<u16>, reason: String) -> Option<Uint8Array> {
    with_open(handle, |socket| {
        let _ = socket.close(code.map(|code| CloseFrame {
            code: code.into(),
            reason: reason.into(),
        }));
        drain(socket)
    })
}

#[napi(catch_unwind)]
pub fn web_socket_release(handle: u32) {
    CONNECTIONS.with_borrow_mut(|connections| connections.open.remove(&handle));
}
