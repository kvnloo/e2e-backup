//! One client of a runner: it connects, sends a request, and reads the answer, inside the call's own time.
//!
//! A runner that is gone is started again when this machine can, but a request that may have reached it is never sent
//! twice unless it only reads.

use super::protocol::{HttpHead, Proof, REPLY_HEAD, Reply, ReplyHead, VERSION, http_head, http_request, nonce, prove, request_frame};
use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::{Duration, Instant};

/// How long a socket blocks before the call's cancel and deadline are looked at again.
pub const SLICE: Duration = Duration::from_millis(50);
/// The longest a connection may take to open, and the runner behind it to say who it is.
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
    /// Connects on a thread of its own, since neither the lookup of a name nor `connect` can be told to stop.
    fn open(&self, call: &Call) -> Outcome<Box<dyn Wire>> {
        let limit = call.remaining().min(CONNECT);
        let until = Instant::now() + limit;
        let (sender, opened) = channel();
        let route = self.clone();
        std::thread::spawn(move || sender.send(route.connect(limit)));
        loop {
            let answer = opened.recv_timeout(SLICE);
            call.check()?;
            match answer {
                Ok(Ok(wire)) => return Ok(wire),
                Ok(Err(error)) => return Err(unreachable(&error, call)),
                Err(RecvTimeoutError::Timeout) if Instant::now() < until => {}
                Err(_) => return Err(unreachable(&"it took too long", call)),
            }
        }
    }

    fn connect(&self, limit: Duration) -> std::io::Result<Box<dyn Wire>> {
        match self {
            Self::Tcp { host, port } | Self::Http { host, port } => {
                let until = Instant::now() + limit;
                let mut failure = std::io::Error::new(ErrorKind::NotFound, format!("{host} has no address"));
                for address in (host.as_str(), *port).to_socket_addrs()? {
                    let left = until.saturating_duration_since(Instant::now());
                    match TcpStream::connect_timeout(&address, left.max(Duration::from_millis(1))) {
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
                let stream = super::usbmuxd::Usbmuxd::system().connect(udid, *port, limit)?;
                stream.set_read_timeout(Some(SLICE))?;
                stream.set_write_timeout(Some(SLICE))?;
                Ok(Box::new(stream))
            }
        }
    }
}

fn unreachable(why: &dyn std::fmt::Display, call: &Call) -> DriverFailure {
    DriverFailure::engine(format!("{}: the XCTest runner cannot be reached: {why}", call.label())).retryable()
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
                .with_hint("use the runner that ships with this version of @e2e-dev/mobile-experimental"));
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
            call.check().and_then(|()| self.connect(call)).map_err(|failure| match failure.code {
                DriverErrorCode::Timeout if busy => DriverFailure::new(failure.code, format!("{}: another client drives the XCTest runner", call.label())),
                _ => failure,
            })?;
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
                    Some(refusal) => return Err(refused(refusal.into_failure(call.label()), effect)),
                    // The engine gave up on it, whatever the runner did.
                    None => return call.check().map(|()| reply).map_err(|stopped| if effect == Effect::Act { stopped.delivered() } else { stopped }),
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
        let Err(unreachable) = self.reach(call) else { return Ok(()) };
        call.check()?;
        let Some(restart) = self.restart.as_mut() else { return Err(unreachable) };
        self.link = restart(call)?;
        self.reach(call)
    }

    /// Opens a connection, and has the runner prove that it knows the token before the token goes out: when a runner ends,
    /// any program on this machine can take its port. A proxy asks for the token first, so over HTTP it does go out.
    fn reach(&mut self, call: &Call) -> Outcome<()> {
        let mut wire = self.link.route.open(call)?;
        if !matches!(self.link.route, Route::Http { .. }) {
            let nonce = nonce();
            let hello = request_frame(&json!({ "op": "hello", "nonce": nonce }))?;
            let limited = Call::new(call.label(), call.remaining().min(CONNECT), call.token().clone());
            let answer = write_all(wire.as_mut(), &hello, &limited).and_then(|()| read_reply(wire.as_mut(), Vec::new(), &limited));
            call.check()?;
            match answer {
                Ok(reply) if reply.read::<Proof>().is_ok_and(|answer| answer.proof == prove(&self.link.token, &nonce)) => {}
                Ok(_) => {
                    let why = format!("{}: what answers at the XCTest runner's address does not know the session's token", call.label());
                    return Err(DriverFailure::invalid_config(why)
                        .with_hint("check the token, and that the runner ships with this version of @e2e-dev/mobile-experimental"));
                }
                Err(Why::Lost(cause)) => return Err(unreachable(&cause, call)),
                Err(Why::Stopped(_)) => return Err(unreachable(&"it did not answer", call)),
            }
        }
        self.wire = Some((wire, Instant::now()));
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

/// The runner cannot tell a request that reads from one that acts, and calls either delivered when it cannot be sure.
fn refused(failure: DriverFailure, effect: Effect) -> DriverFailure {
    if effect == Effect::Act {
        return failure;
    }
    let failure = DriverFailure { delivered: false, ..failure };
    if failure.code == DriverErrorCode::EngineFailure { failure.retryable() } else { failure }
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

/// Reads until `received` holds `wanted` bytes or more. A runner that sends a little at a time gets no more than the call's time.
fn read_until(wire: &mut dyn Wire, mut received: Vec<u8>, wanted: usize, call: &Call) -> Result<Vec<u8>, Why> {
    let mut buffer = vec![0; wanted.saturating_sub(received.len()).clamp(4 << 10, 256 << 10)];
    while received.len() < wanted {
        call.check().map_err(Why::Stopped)?;
        match wire.read(&mut buffer) {
            Ok(0) => return Err(Why::Lost("it closed the connection".into())),
            Ok(count) => received.extend_from_slice(&buffer[..count]),
            Err(error) => pause(&error)?,
        }
    }
    Ok(received)
}

fn write_all(wire: &mut dyn Wire, mut bytes: &[u8], call: &Call) -> Result<(), Why> {
    while !bytes.is_empty() {
        call.check().map_err(Why::Stopped)?;
        match wire.write(bytes) {
            Ok(0) => return Err(Why::Lost("it closed the connection".into())),
            Ok(count) => bytes = &bytes[count..],
            Err(error) => pause(&error)?,
        }
    }
    Ok(())
}

/// A socket's time slice that ran out only means that the call is looked at again; any other error is the connection's end.
fn pause(error: &std::io::Error) -> Result<(), Why> {
    match error.kind() {
        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted => Ok(()),
        _ => Err(Why::Lost(error.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::super::protocol::reply_frame;
    use super::*;
    use crate::call::CancelToken;

    /// A runner that sends and takes one byte at a time, so no read or write ever waits. The engine cancels at byte `at`.
    struct Trickle {
        reply: Vec<u8>,
        moved: usize,
        at: usize,
        token: CancelToken,
    }

    impl Trickle {
        fn step(&mut self) {
            self.moved += 1;
            if self.moved == self.at {
                self.token.cancel();
            }
        }
    }

    impl Read for Trickle {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            assert!(!self.token.is_cancelled(), "a cancelled call reads no more");
            buffer[0] = self.reply.remove(0);
            self.step();
            Ok(1)
        }
    }

    impl Write for Trickle {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            assert!(!self.token.is_cancelled(), "a cancelled call writes no more");
            self.step();
            Ok(1)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_cancel_ends_an_exchange_whose_every_read_and_write_makes_progress() {
        let request = json!({ "op": "tap" });
        let sent = request_frame(&json!({ "op": "tap", "token": "secret" })).unwrap().len();
        let reply = reply_frame(true, "null", b"");
        let cancelled_at = |at, effect| {
            let token = CancelToken::default();
            let call = Call::new("tap", Duration::from_secs(60), token.clone());
            let link = Link { route: Route::Tcp { host: "127.0.0.1".into(), port: 1 }, token: "secret".into() };
            let wire = Trickle { reply: reply.clone(), moved: 0, at, token };
            let mut client = Client { link, wire: Some((Box::new(wire), Instant::now())), restart: None };
            let failure = client.send(effect, request.clone(), &call).err().unwrap();
            assert_eq!(failure.code, DriverErrorCode::Cancelled);
            failure.delivered
        };
        assert!(!cancelled_at(3, Effect::Act), "a part of a request is none");
        assert!(cancelled_at(sent, Effect::Act), "the runner has all of it");
        assert!(cancelled_at(sent + 3, Effect::Act));
        assert!(cancelled_at(sent + reply.len(), Effect::Act), "the answer came too late");
        assert!(!cancelled_at(sent + reply.len(), Effect::Read));
    }
}
