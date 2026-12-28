//! Runs Xcode's command line tools inside a call's own time.

use crate::call::Call;
use crate::types::{DriverFailure, Outcome};
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(5);

/// How long what a tool started may keep its output open after the tool itself ended.
const DRAINS: Duration = Duration::from_secs(1);

pub struct Output {
    pub ok: bool,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

impl Output {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).trim().to_owned()
    }

    /// The last lines of what the tool said about its failure.
    pub fn complaint(&self) -> String {
        let said = if self.stderr.trim().is_empty() { self.text() } else { self.stderr.trim().to_owned() };
        tail(&said, 6)
    }
}

pub fn tail(text: &str, lines: usize) -> String {
    let all: Vec<&str> = text.lines().filter(|line| !line.trim().is_empty()).collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

/// Runs a tool to its end, and ends it with everything it started when the call stops first.
pub fn run(command: &mut Command, call: &Call) -> Outcome<Output> {
    call.check()?;
    let name = Path::new(command.get_program()).file_name().unwrap_or_default().to_string_lossy().into_owned();
    let failed = |error: std::io::Error| DriverFailure::engine(format!("{}: {name} could not run: {error}", call.label()));
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0).spawn().map_err(failed)?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());
    let status = loop {
        if let Some(status) = child.try_wait().map_err(failed)? {
            break status;
        }
        if let Err(stopped) = call.wait(POLL) {
            end(&mut child);
            return Err(stopped);
        }
    };
    // What the tool started can hold its output open for good.
    let held = || !(stdout.thread.is_finished() && stderr.thread.is_finished());
    let over = Instant::now() + DRAINS;
    while held() && Instant::now() < over {
        if let Err(stopped) = call.wait(POLL) {
            end_group(child.id());
            return Err(stopped);
        }
    }
    if held() {
        end_group(child.id());
    }
    Ok(Output { ok: status.success(), stdout: stdout.take(), stderr: String::from_utf8_lossy(&stderr.take()).into_owned() })
}

/// `run` for a command that changes the device: once it started, it may have done so.
pub fn act(command: &mut Command, call: &Call) -> Outcome<Output> {
    call.check()?;
    run(command, call).map_err(DriverFailure::delivered)
}

/// Installs an app after `remove` took the old one away. Once that one is gone, a failure has changed the device.
pub fn reinstall<T>(remove: impl FnOnce() -> Outcome<bool>, install: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    let removed = remove()?;
    install().map_err(|failure| if removed { failure.delivered() } else { failure })
}

/// What a pipe has said so far. Its thread is never joined: a process that left the group can hold the pipe for good.
struct Drain {
    read: Arc<Mutex<Vec<u8>>>,
    thread: JoinHandle<()>,
}

impl Drain {
    fn take(&self) -> Vec<u8> {
        std::mem::take(&mut self.read.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> Drain {
    let read = Arc::new(Mutex::new(Vec::new()));
    let kept = read.clone();
    let thread = std::thread::spawn(move || {
        let (mut pipe, mut chunk) = (pipe, [0; 8192]);
        while let Some(Ok(length @ 1..)) = pipe.as_mut().map(|pipe| pipe.read(&mut chunk)) {
            kept.lock().unwrap_or_else(PoisonError::into_inner).extend_from_slice(&chunk[..length]);
        }
    });
    Drain { read, thread }
}

/// Ends a child that leads its own process group, and that group.
pub fn end(child: &mut Child) {
    end_group(child.id());
    let _ = child.wait();
}

pub fn end_group(leader: u32) {
    let _ = Command::new("/bin/kill").args(["-KILL", "--", &format!("-{leader}")]).stdin(Stdio::null()).stderr(Stdio::null()).status();
}

/// The developer directory of the Xcode in use, as `xcode-select -p` answers it.
pub fn developer_dir() -> PathBuf {
    let chosen = std::env::var_os("DEVELOPER_DIR").filter(|dir| !dir.is_empty()).map(PathBuf::from);
    let chosen = chosen.or_else(|| std::fs::read_link("/var/db/xcode_select_link").ok());
    let chosen = chosen.unwrap_or_else(|| "/Applications/Xcode.app/Contents/Developer".into());
    // `DEVELOPER_DIR` may name the app itself, as `xcrun` allows.
    let inside = chosen.join("Contents/Developer");
    if inside.is_dir() { inside } else { chosen }
}

/// One of Xcode's own tools, started without the lookup `xcrun` does each time.
pub fn xcode_tool(name: &str) -> Outcome<Command> {
    let path = developer_dir().join("usr/bin").join(name);
    if path.exists() {
        return Ok(Command::new(path));
    }
    Err(DriverFailure::invalid_config(format!("{name} is not in the selected Xcode: {}", developer_dir().display()))
        .with_hint("install Xcode, then select it: sudo xcode-select -s /Applications/Xcode.app"))
}

/// The version and build of the Xcode in use.
pub fn xcode_version() -> Outcome<(String, String)> {
    let path = developer_dir().join("../version.plist");
    let read = plist::Value::from_file(&path).ok().and_then(|plist| {
        let text = |key: &str| Some(plist.as_dictionary()?.get(key)?.as_string()?.to_owned());
        Some((text("CFBundleShortVersionString")?, text("ProductBuildVersion")?))
    });
    read.ok_or_else(|| {
        DriverFailure::invalid_config(format!("no Xcode is selected: {} cannot be read", path.display()))
            .with_hint("install Xcode, then select it: sudo xcode-select -s /Applications/Xcode.app")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::call::CancelToken;
    use crate::types::DriverErrorCode;

    #[test]
    fn a_failed_install_is_delivered_once_the_old_app_is_gone() {
        let failed = || Err::<(), _>(DriverFailure::engine("no space").retryable());
        let gone = reinstall(|| Ok(true), failed).unwrap_err();
        assert_eq!((gone.delivered, gone.retryable), (true, false));
        assert!(!reinstall(|| Ok(false), failed).unwrap_err().delivered, "there was no app to remove");
        assert!(reinstall(|| Err(DriverFailure::engine("busy")), || -> Outcome<()> { panic!("nothing was removed") }).is_err());
    }

    #[test]
    fn a_tool_that_outlives_the_call_is_ended_with_its_children() {
        let call = Call::new("openApp", Duration::from_millis(200), CancelToken::default());
        let marker = std::env::temp_dir().join(format!("e2e-tool-{}", std::process::id()));
        let script = format!("(sleep 1; touch {}) & wait", marker.display());
        let failure = act(Command::new("/bin/sh").args(["-c", &script]), &call).err().expect("it ran out of time");
        assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, true));
        std::thread::sleep(Duration::from_millis(1200));
        assert!(!marker.exists());
    }

    #[test]
    fn a_tool_that_ended_is_not_waited_for_while_its_child_holds_the_output() {
        let started = Instant::now();
        let call = Call::new("openApp", Duration::from_secs(20), CancelToken::default());
        // The second one also leaves the tool's process group, so ending that does not reach it.
        for child in ["sleep 30 &", "perl -MPOSIX -e 'POSIX::setsid(); sleep 30' &"] {
            let output = run(Command::new("/bin/sh").args(["-c", &format!("echo done; {child}")]), &call).unwrap();
            assert_eq!((output.ok, output.text().as_str()), (true, "done"));
        }
        let short = Call::new("openApp", Duration::from_millis(200), CancelToken::default());
        let failure = run(Command::new("/bin/sh").args(["-c", "sleep 30 &"]), &short).err().expect("it ran out of time");
        assert_eq!(failure.code, DriverErrorCode::Timeout);
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
