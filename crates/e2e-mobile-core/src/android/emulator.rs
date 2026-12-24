//! The Android virtual devices of this machine: which there are, and how one is booted.

use super::adb::{Server, quiet, sdk_tool};
use super::console::{Console, port_of};
use super::describe;
use crate::call::Call;
use crate::types::*;
use std::fs::File;
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::{Child, ExitStatus};
use std::sync::{Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

/// The console ports an ADB server looks for emulators on. Each takes the next one too, for its adbd.
const PORTS: std::ops::RangeInclusive<u16> = 5554..=5584;

const POLL: Duration = Duration::from_millis(250);

/// How long to wait for word from the ADB server before looking whether the emulator itself still runs.
const LOOK: Duration = Duration::from_secs(1);

/// The ports of the boots that are under way. An emulator takes its own only a while after it started.
static BOOTING: Mutex<Vec<u16>> = Mutex::new(Vec::new());

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Avd {
    pub name: String,
    directory: Option<PathBuf>,
}

impl Avd {
    pub fn info(&self) -> DeviceInfo {
        let config = self.directory.as_ref().and_then(|directory| std::fs::read_to_string(directory.join("config.ini")).ok()).unwrap_or_default();
        let value =
            |key: &str| config.lines().find_map(|line| line.split_once('=').filter(|(name, _)| name.trim() == key).map(|(_, value)| value.trim().to_owned()));
        let tv = value("tag.id").is_some_and(|tag| tag.contains("tv"));
        DeviceInfo {
            id: self.name.clone(),
            name: value("avd.ini.displayname").unwrap_or_else(|| self.name.replace('_', " ")),
            platform: Platform::Android,
            kind: if tv { DeviceKind::Tv } else { DeviceKind::Emulator },
            backend: DeviceBackend::Android,
            os_version: None,
            booted: false,
        }
    }
}

fn avd_home() -> Option<PathBuf> {
    let variable = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    variable("ANDROID_AVD_HOME")
        .or_else(|| variable("ANDROID_USER_HOME").map(|home| home.join("avd")))
        .or_else(|| variable("ANDROID_EMULATOR_HOME").map(|home| home.join("avd")))
        .or_else(|| std::env::home_dir().map(|home| home.join(".android").join("avd")))
}

/// The AVDs, by the files `emulator -list-avds` reads, without the second that starting it takes.
pub fn avds() -> Vec<Avd> {
    avd_home().map(|home| avds_in(&home)).unwrap_or_default()
}

fn avds_in(home: &Path) -> Vec<Avd> {
    let Ok(entries) = std::fs::read_dir(home) else { return Vec::new() };
    let mut avds: Vec<Avd> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "ini"))
        .filter_map(|path| {
            let name = path.file_stem()?.to_str()?.to_owned();
            let ini = std::fs::read_to_string(&path).ok()?;
            let directory = ini.lines().find_map(|line| line.strip_prefix("path=")).map(|path| PathBuf::from(path.trim()));
            Some(Avd { name, directory })
        })
        .collect();
    avds.sort_by(|a, b| a.name.cmp(&b.name));
    avds
}

/// Boots an AVD on a free port, and returns once a session can open on it. The emulator outlives this process; it is ended
/// again only when the boot fails.
pub fn boot(server: &Server, avd: &str, call: &Call) -> Outcome<DeviceInfo> {
    let taken: Vec<u16> = server.devices(call)?.iter().filter_map(|device| port_of(&device.serial)).collect();
    let port = reserve_port(&taken).ok_or_else(|| {
        DriverFailure::engine(format!("{}: every emulator port of this machine is taken", call.label())).with_hint("shut an emulator down first")
    })?;
    let booted = boot_on(server, avd, port, &[], call);
    release_port(port);
    booted
}

/// A free port that no other boot of this process gets until it is released.
fn reserve_port(taken: &[u16]) -> Option<u16> {
    let is_free = |port: u16| TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok();
    let mut booting = BOOTING.lock().unwrap_or_else(PoisonError::into_inner);
    let port = PORTS.step_by(2).find(|port| !booting.contains(port) && !taken.contains(port) && is_free(*port) && is_free(port + 1))?;
    booting.push(port);
    Some(port)
}

fn release_port(port: u16) {
    BOOTING.lock().unwrap_or_else(PoisonError::into_inner).retain(|booting| *booting != port);
}

fn boot_on(server: &Server, avd: &str, port: u16, options: &[&str], call: &Call) -> Outcome<DeviceInfo> {
    let emulator = sdk_tool("emulator", "emulator");
    let log = std::env::temp_dir().join(format!("e2e-emulator-{port}-{}.log", std::process::id()));
    let output = File::create(&log).and_then(|file| Ok((file.try_clone()?, file)));
    let (output, errors) = output.map_err(|error| DriverFailure::engine(format!("{}: could not write {}: {error}", call.label(), log.display())))?;
    let mut command = quiet(&emulator);
    command.args(["-avd", avd, "-port", &port.to_string(), "-no-snapshot", "-no-boot-anim"]).args(options).stdout(output).stderr(errors);
    if is_headless() {
        command.args(["-no-window", "-no-audio"]);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A Ctrl-C in the terminal ends this process, not the device.
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| {
        DriverFailure::engine(format!("{}: could not run {}: {error}", call.label(), emulator.to_string_lossy()))
            .with_hint("install the Android emulator, and set ANDROID_HOME to the SDK that has it")
    })?;
    let serial = format!("emulator-{port}");
    let booted = wait_until_booted(server, &serial, Some((&mut child, &log)), call);
    match booted {
        Ok(_) => drop(reap(child)),
        Err(_) => end(&mut child, avd, port, call),
    }
    let _ = std::fs::remove_file(&log);
    booted
}

/// A machine nobody watches has no screen to show a window on.
fn is_headless() -> bool {
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    set("CI") || (cfg!(target_os = "linux") && !set("DISPLAY") && !set("WAYLAND_DISPLAY"))
}

/// Waits for an emulator to end, on a thread of its own. Without that it stays a zombie for as long as this process runs.
fn reap(mut child: Child) -> std::io::Result<JoinHandle<()>> {
    std::thread::Builder::new().name("e2e-emulator".into()).spawn(move || drop(child.wait()))
}

/// How a started emulator ended, once it did. On Windows the child only launches it, and may be done while it runs.
fn ended(child: &mut Child) -> Option<ExitStatus> {
    child.try_wait().ok().flatten().filter(|status| !(cfg!(windows) && status.success()))
}

fn end(child: &mut Child, avd: &str, port: u16, call: &Call) {
    // On Windows ending the child leaves the emulator, which its console ends. The port may be another emulator's by now.
    if cfg!(windows) && ended(child).is_none() {
        let ending = call.cleanup(Duration::from_secs(2));
        let _ = Console::open(port, &ending).and_then(|mut console| if console.avd(&ending)? == avd { console.kill(&ending) } else { Ok(()) });
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Waits until Android on the device has started, which is well after ADB first lists it.
pub fn wait_until_booted(server: &Server, serial: &str, mut started: Option<(&mut Child, &Path)>, call: &Call) -> Outcome<DeviceInfo> {
    loop {
        let looking = call.capped(LOOK);
        let listed = server.track_devices(&looking, |devices| Ok(devices.iter().find(|device| device.serial == serial && device.is_ready()).cloned()));
        let listed = match listed {
            Ok(listed) => Some(listed),
            Err(failure) if failure.code == DriverErrorCode::Timeout => None,
            Err(failure) => return Err(failure),
        };
        if let Some(listed) = &listed {
            // A device that just appeared drops its first connections.
            let limited = call.capped(Duration::from_secs(5));
            let ready = server.device(serial, &limited).and_then(|device| {
                let booted = device.shell("getprop sys.boot_completed", &limited)?.text() == "1";
                Ok(booted && device.ask(&["package", "path", "android"], &limited)?.starts_with("package:"))
            });
            if ready.unwrap_or(false) {
                return Ok(describe(server, listed, call));
            }
        }
        if let Some((child, log)) = started.as_mut()
            && let Some(status) = ended(child)
        {
            let output = std::fs::read(log).unwrap_or_default();
            let output = String::from_utf8_lossy(&output);
            let reasons: Vec<&str> = output.lines().filter(|line| ["ERROR", "FATAL", "PANIC"].iter().any(|level| line.contains(level))).collect();
            return Err(DriverFailure::engine(format!("{}: the emulator ended with {status}: {}", call.label(), reasons.join("; "))));
        }
        call.check()?;
        if listed.is_some() {
            call.wait(POLL)?;
        }
    }
}

#[cfg(test)]
mod tests;
