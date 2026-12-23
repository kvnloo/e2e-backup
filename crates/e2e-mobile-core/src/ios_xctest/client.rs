//! One client of a runner: it connects, sends a request, and reads the answer, inside the call's own time.
//!
//! A runner that is gone is started again when this machine can, but a request that may have reached it is never sent
//! twice unless it only reads.

use super::protocol::{HttpHead, REPLY_HEAD, Reply, ReplyHead, VERSION, http_head, http_request, request_frame};
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

/// How long a socket blocks before the call's cancel and deadline are looked at again.
pub const SLICE: Duration = Duration::from_millis(50);
/// The longest a connection may take to open.
const CONNECT: Duration = Duration::from_secs(5);
/// A connection unused for this long is tried with a ping before input goes over it, since a dead one takes the input's
/// bytes and only then says so.
const STALE: Duration = Duration::from_secs(1);

pub trait Wire: Read + Write + Send {}
impl<T: Read + Write + Send> Wire for T {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Route {
    /// A simulator on this Mac's loopback, a phone inside CoreDevice's tunnel, or a runner in a cloud.
    Tcp { host: String, port: u16 },
    /// The same, for a proxy that forwards HTTP alone.
    Http { host: String, port: u16 },
    /// A phone on a cable.
    #[cfg(target_os = "macos")]
    Usb { udid: String, port: u16 },
}

impl Route {
    fn open(&self, call: &Call) -> std::io::Result<Box<dyn Wire>> {
        match self {
            Self::Tcp { host, port } | Self::Http { host, port } => {
                let mut failure = std::io::Error::new(ErrorKind::NotFound, format!("{host} has no address"));
                for address in (host.as_str(), *port).to_socket_addrs()? {
                    match TcpStream::connect_timeout(&address, call.remaining().clamp(Duration::from_millis(1), CONNECT)) {
                        Ok(stream) => {
                            stream.set_nodelay(true)?;
                            stream.set_read_timeout(Some(SLICE))?;
                            stream.set_write_timeout(Some(SLICE))?;
                            return Ok(Box::new(stream));
                        }
                        Err(error) => failure = error,
                    }
                }
                Err(failure)
            }
            #[cfg(target_os = "macos")]
            Self::Usb { udid, port } => {
                let stream = super::usbmuxd::Usbmuxd::system().connect(udid, *port)?;
                stream.set_read_timeout(Some(SLICE))?;
                stream.set_write_timeout(Some(SLICE))?;
                Ok(Box::new(stream))
            }
        }
    }
}

/// Where a runner is, and what it takes to be let in.
#[derive(Clone, PartialEq, Eq)]
pub struct Link {
    pub route: Route,
    pub token: String,
}

/// Starts the runner again and says where it is now.
pub type Restart = Box<dyn FnMut(&Call) -> Outcome<Link> + Send>;

/// Whether a request can be sent again when its answer was lost.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Read,
    Act,
}

/// What the runner says about itself and its device.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Greeting {
    protocol: u32,
    pub scale: f64,
    pub os_version: String,
    pub name: String,
    pub simulator: bool,
    /// The private XCTest paths this runner found; public ones do the rest.
    pub fast: Vec<String>,
}

pub struct Client {
    link: Link,
    wire: Option<(Box<dyn Wire>, Instant)>,
    restart: Option<Restart>,
}

/// An exchange that did not get its answer.
struct Broken {
    /// The whole request went out, so the runner may have carried it out.
    sent: bool,
    why: Why,
}

enum Why {
    /// The call was cancelled or ran out of time.
    Stopped(DriverFailure),
    Lost(String),
}

impl Client {
    /// `restart` is for a runner that this machine can start again.
    pub fn new(link: Link, restart: Option<Restart>) -> Self {
        Self { link, wire: None, restart }
    }

    /// Asks the runner who it is, which also proves that the token is right and nothing else answers on the port.
    pub fn greet(&mut self, call: &Call) -> Outcome<Greeting> {
        let greeting: Greeting = self.send(Effect::Read, json!({ "op": "ping" }), call)?.read()?;
        if greeting.protocol != VERSION {
            return Err(DriverFailure::invalid_config(format!("the XCTest runner speaks protocol {}, and this driver speaks {VERSION}", greeting.protocol))
                .with_hint("use the runner that ships with this version of @e2e-dev/mobile"));
        }
        Ok(greeting)
    }

    /// Sends one request. A failure after it may have run is `delivered`, unless the request only reads.
    pub fn send(&mut self, effect: Effect, request: Value, call: &Call) -> Outcome<Reply> {
        if effect == Effect::Act && self.wire.as_ref().is_some_and(|(_, used)| used.elapsed() > STALE) {
            self.exchange_until_answered(Effect::Read, json!({ "op": "ping" }), call)?;
        }
        self.exchange_until_answered(effect, request, call)
    }

    fn exchange_until_answered(&mut self, effect: Effect, mut request: Value, call: &Call) -> Outcome<Reply> {
        let mut retried = false;
        let mut busy = false;
        loop {
            call.check().map_err(|failure| match failure.code {
                DriverErrorCode::Timeout if busy => DriverFailure::new(failure.code, format!("{}: another client drives the XCTest runner", call.label())),
                _ => failure,
            })?;
            self.connect(call)?;
            request["token"] = self.link.token.as_str().into();
            let broken = match self.exchange(&request, call) {
                Ok(reply) => match reply.refusal() {
                    Some(refusal) if refusal.is_busy() => {
                        // The runner may still finish a request whose caller gave up, and then it closes that connection.
                        self.wire = None;
                        busy = true;
                        let _ = call.wait(Duration::from_millis(20));
                        continue;
                    }
                    Some(refusal) => return Err(refusal.into_failure(call.label())),
                    None => return Ok(reply),
                },
                Err(broken) => broken,
            };
            self.wire = None;
            let delivered = broken.sent && effect == Effect::Act;
            let failure = match broken.why {
                Why::Stopped(failure) => failure,
                Why::Lost(_) if !delivered && !retried => {
                    retried = true;
                    continue;
                }
                Why::Lost(cause) => DriverFailure::engine(format!("{}: the connection to the XCTest runner was lost: {cause}", call.label())).retryable(),
            };
            return Err(if delivered { failure.delivered() } else { failure });
        }
    }

    /// Connects when there is no connection, and starts the runner first when it is gone.
    fn connect(&mut self, call: &Call) -> Outcome<()> {
        if self.wire.is_some() {
            return Ok(());
        }
        let unreachable = match self.link.route.open(call) {
            Ok(wire) => {
                self.wire = Some((wire, Instant::now()));
                return Ok(());
            }
            Err(error) => error,
        };
        call.check()?;
        let failed = |error| DriverFailure::engine(format!("{}: the XCTest runner cannot be reached: {error}", call.label())).retryable();
        let Some(restart) = self.restart.as_mut() else { return Err(failed(unreachable)) };
        self.link = restart(call)?;
        self.wire = Some((self.link.route.open(call).map_err(failed)?, Instant::now()));
        Ok(())
    }

    fn exchange(&mut self, request: &Value, call: &Call) -> Result<Reply, Broken> {
        let frame = request_frame(request).map_err(|failure| Broken { sent: false, why: Why::Stopped(failure) })?;
        let Some((wire, used)) = self.wire.as_mut() else { return Err(Broken { sent: false, why: Why::Lost("no connection".into()) }) };
        let wire = wire.as_mut();
        let over_http = match &self.link.route {
            Route::Http { host, .. } => Some(http_request(host, &self.link.token, &frame)),
            _ => None,
        };
        write_all(wire, over_http.as_deref().unwrap_or(&frame), call).map_err(|why| Broken { sent: false, why })?;
        let reply = if over_http.is_some() { read_http_reply(wire, call) } else { read_reply(wire, Vec::new(), call) };
        *used = Instant::now();
        if over_http.is_some() {
            self.wire = None;
        }
        reply.map_err(|why| Broken { sent: true, why })
    }
}

fn read_reply(wire: &mut dyn Wire, received: Vec<u8>, call: &Call) -> Result<Reply, Why> {
    let received = read_until(wire, received, REPLY_HEAD, call)?;
    let (head, body) = received.split_first_chunk().ok_or_else(|| Why::Lost("a short answer".into()))?;
    let head = ReplyHead::parse(head).ok_or_else(|| Why::Lost("something else answers on its port".into()))?;
    let mut body = read_until(wire, body.to_vec(), head.body(), call)?;
    body.truncate(head.body());
    Ok(head.reply(body))
}

fn read_http_reply(wire: &mut dyn Wire, call: &Call) -> Result<Reply, Why> {
    let mut received = Vec::new();
    loop {
        let more = received.len() + 1;
        received = read_until(wire, received, more, call)?;
        match http_head(&received) {
            Some(HttpHead::Partial) => {}
            // The runner puts its refusal of a token in the body, as it does every other answer.
            Some(HttpHead::Complete { status: 200 | 401, body }) => {
                return read_reply(wire, received.split_off(body), call);
            }
            Some(HttpHead::Complete { status, .. }) => return Err(Why::Lost(format!("HTTP status {status}"))),
            None => return Err(Why::Lost("something else answers on its port".into())),
        }
    }
}

/// Reads until `received` holds `wanted` bytes or more.
fn read_until(wire: &mut dyn Wire, mut received: Vec<u8>, wanted: usize, call: &Call) -> Result<Vec<u8>, Why> {
    let mut buffer = vec![0; wanted.saturating_sub(received.len()).clamp(4 << 10, 256 << 10)];
    while received.len() < wanted {
        match wire.read(&mut buffer) {
            Ok(0) => return Err(Why::Lost("it closed the connection".into())),
            Ok(count) => received.extend_from_slice(&buffer[..count]),
            Err(error) => pause(&error, call)?,
        }
    }
    Ok(received)
}

fn write_all(wire: &mut dyn Wire, mut bytes: &[u8], call: &Call) -> Result<(), Why> {
    while !bytes.is_empty() {
        match wire.write(bytes) {
            Ok(0) => return Err(Why::Lost("it closed the connection".into())),
            Ok(count) => bytes = &bytes[count..],
            Err(error) => pause(&error, call)?,
        }
    }
    Ok(())
}

/// A socket's time slice that ran out is the moment to look at the call; any other error is the connection's end.
fn pause(error: &std::io::Error, call: &Call) -> Result<(), Why> {
    match error.kind() {
        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted => call.check().map_err(Why::Stopped),
        _ => Err(Why::Lost(error.to_string())),
    }
}
