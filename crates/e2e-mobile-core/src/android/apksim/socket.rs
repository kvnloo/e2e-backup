//! The control socket of a running engine: a line out, then `OK <bytes>` and as many bytes, or `ERR <reason>`.
//!
//! The engine serves one connection at a time, and an idle one keeps everybody else waiting. So each command has its own.

use crate::call::Call;
use crate::types::{DriverErrorCode, DriverFailure, Outcome};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

/// How long one read or write blocks before the call's token and deadline are looked at again.
const SLICE: Duration = Duration::from_millis(20);

/// How long an engine has to say that it is there.
const PING: Duration = Duration::from_millis(500);

/// macOS refuses a connection while the queue is full, as it does when nobody listens.
const REFUSED_AGAIN: Duration = Duration::from_millis(10);

const NO_APP_YET: &str = "no app process in this instance";

const MOST_HEADER: usize = 32;
const MOST_REASON: usize = 8 * 1024;
const MOST_PAYLOAD: usize = 64 << 20;

pub struct Control {
    path: PathBuf,
}

/// Why a command has no answer.
enum Lost {
    /// It never went out whole, so nothing ran.
    Unsent(DriverFailure),
    /// It may have run.
    Unanswered(DriverFailure),
    /// The engine said no. The reason can quote the command.
    Refused(String),
}

fn not_running(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: no app runs in the apksim instance", call.label())).with_hint("open the app first")
}

fn ended(call: &Call) -> DriverFailure {
    DriverFailure::new(DriverErrorCode::AppNotOpen, format!("{}: the app ended before it answered", call.label()))
}

impl Control {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    fn connect(&self, call: &Call) -> Outcome<UnixStream> {
        let mut again = true;
        loop {
            call.check()?;
            let connected = UnixStream::connect(&self.path).and_then(|stream| {
                stream.set_read_timeout(Some(SLICE))?;
                stream.set_write_timeout(Some(SLICE))?;
                Ok(stream)
            });
            match connected {
                Ok(stream) => return Ok(stream),
                Err(error) if error.kind() == ErrorKind::ConnectionRefused && again => {
                    again = false;
                    call.wait(REFUSED_AGAIN)?;
                }
                Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => return Err(not_running(call)),
                Err(error) if error.kind() == ErrorKind::InvalidInput => {
                    return Err(DriverFailure::invalid_config(format!("{}: the path of the apksim instance is too long for a socket", call.label()))
                        .with_hint("give the instance a shorter name, or set DROIDSIM_ROOT to a shorter path"));
                }
                Err(error) => return Err(DriverFailure::engine(format!("{}: could not reach the apksim instance: {error}", call.label()))),
            }
        }
    }

    fn exchange(&self, command: &str, call: &Call) -> Result<Vec<u8>, Lost> {
        if command.contains(['\r', '\n', '\0']) {
            return Err(Lost::Unsent(DriverFailure::invalid_argument(format!("{}: a control character is in the way of the command", call.label()))));
        }
        let mut stream = self.connect(call).map_err(Lost::Unsent)?;
        // The engine runs a line once its end is there.
        write_all(&mut stream, format!("{command}\n").as_bytes(), call).map_err(Lost::Unsent)?;
        let lost = Lost::Unanswered;
        let strange = || lost(DriverFailure::engine(format!("{}: the apksim engine sent no answer this driver knows", call.label())));
        let mut bytes = Vec::with_capacity(4096);
        let end = loop {
            if let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
                break end;
            }
            let most = if bytes.starts_with(b"ERR ") { MOST_REASON } else { MOST_HEADER };
            if bytes.len() > most {
                return Err(strange());
            }
            if read_some(&mut stream, &mut bytes, call).map_err(lost)? == 0 {
                return Err(lost(ended(call)));
            }
        };
        let mut payload = bytes.split_off(end + 1);
        let header = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if let Some(reason) = header.strip_prefix("ERR") {
            return Err(Lost::Refused(reason.trim().to_owned()));
        }
        let length = header.strip_prefix("OK ").filter(|_| end <= MOST_HEADER).and_then(|length| length.parse::<usize>().ok());
        let length = length.filter(|length| *length <= MOST_PAYLOAD).ok_or_else(strange)?;
        payload.reserve_exact(length.saturating_sub(payload.len()));
        while payload.len() < length {
            if read_some(&mut stream, &mut payload, call).map_err(lost)? == 0 {
                return Err(lost(ended(call)));
            }
        }
        payload.truncate(length);
        Ok(payload)
    }

    /// A command that changes nothing.
    pub fn read(&self, command: &str, call: &Call) -> Outcome<Vec<u8>> {
        self.exchange(command, call).map_err(|lost| match lost {
            Lost::Unsent(failure) | Lost::Unanswered(failure) => failure,
            Lost::Refused(reason) => DriverFailure::engine(format!("{}: the apksim engine refused `{command}`: {reason}", call.label())),
        })
    }

    pub fn read_text(&self, command: &str, call: &Call) -> Outcome<String> {
        self.read(command, call).map(|answer| String::from_utf8_lossy(&answer).into_owned())
    }

    /// A command that changes the app or the engine, and carries nothing of the user's.
    pub fn act(&self, command: &str, call: &Call) -> Outcome<String> {
        let refused = |reason: String| DriverFailure::engine(format!("{}: the apksim engine refused `{command}`: {reason}", call.label())).delivered();
        let answer = self.change(command, call, refused)?;
        if failed(&answer) { Err(DriverFailure::engine(format!("{}: the app did not take `{command}`", call.label())).delivered()) } else { Ok(answer) }
    }

    /// A command that carries what the user typed or a link, which no failure repeats: `refused` says what is wrong instead of
    /// the engine. It answers `OK` when a field refuses a text, and says so in the last word.
    pub fn deliver(&self, command: &str, refused: impl Fn() -> DriverFailure, call: &Call) -> Outcome<String> {
        let answer = self.change(command, call, |_| refused().delivered())?;
        if failed(&answer) { Err(refused().delivered()) } else { Ok(answer) }
    }

    fn change(&self, command: &str, call: &Call, refused: impl FnOnce(String) -> DriverFailure) -> Outcome<String> {
        let answer = self.exchange(command, call).map_err(|lost| match lost {
            Lost::Unsent(failure) => failure,
            Lost::Unanswered(failure) => failure.delivered(),
            // The engine answers before the app in it is there.
            Lost::Refused(reason) if reason.contains(NO_APP_YET) => not_running(call),
            Lost::Refused(reason) => refused(reason),
        })?;
        Ok(String::from_utf8_lossy(&answer).into_owned())
    }

    /// Whether an engine is there. One that hangs is not.
    pub fn answers(&self, call: &Call) -> Outcome<bool> {
        let limited = crate::android::within(call, PING);
        let pong = self.exchange("ping", &limited).is_ok_and(|answer| answer.trim_ascii() == b"pong");
        call.check()?;
        Ok(pong)
    }

    /// Whether something listens, though it may be too busy to answer.
    pub fn listens(&self) -> bool {
        UnixStream::connect(&self.path).is_ok()
    }
}

fn failed(answer: &str) -> bool {
    answer.split_whitespace().next_back() == Some("FAILED")
}

fn is_slice_over(error: &std::io::Error) -> bool {
    matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted)
}

fn write_all(stream: &mut UnixStream, mut bytes: &[u8], call: &Call) -> Outcome<()> {
    while !bytes.is_empty() {
        call.check()?;
        match stream.write(bytes) {
            Ok(0) => return Err(ended(call)),
            Ok(count) => bytes = &bytes[count..],
            Err(error) if is_slice_over(&error) => {}
            Err(error) if matches!(error.kind(), ErrorKind::BrokenPipe | ErrorKind::ConnectionReset) => return Err(ended(call)),
            Err(error) => return Err(DriverFailure::engine(format!("{}: writing to the apksim engine failed: {error}", call.label()))),
        }
    }
    Ok(())
}

/// Appends what is there, waiting for the first byte. Zero is the end of the stream.
fn read_some(stream: &mut UnixStream, bytes: &mut Vec<u8>, call: &Call) -> Outcome<usize> {
    let mut chunk = [0; 64 * 1024];
    loop {
        call.check()?;
        match stream.read(&mut chunk) {
            Ok(count) => {
                bytes.extend_from_slice(&chunk[..count]);
                return Ok(count);
            }
            Err(error) if is_slice_over(&error) => {}
            Err(error) if error.kind() == ErrorKind::ConnectionReset => return Ok(0),
            Err(error) => return Err(DriverFailure::engine(format!("{}: reading from the apksim engine failed: {error}", call.label()))),
        }
    }
}
