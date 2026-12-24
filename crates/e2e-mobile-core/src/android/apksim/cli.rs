//! The `android` command, for the few things no socket does: `install`, `uninstall`, `list`, and `run`.

use super::instance::Instance;
use crate::android::adb::quiet;
use crate::android::within;
use crate::call::Call;
use crate::types::{DriverFailure, InstalledAppInfo, Outcome};
use serde::Deserialize;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Turns apksim on in the CLI.
const FEATURE: &str = "ANDROID_CLI_APKSIM";
const ARGUMENTS: [&str; 3] = ["--no-metrics", "apksim", "--"];

const POLL: Duration = Duration::from_millis(10);

/// How long an app gets to end by itself.
const QUITS: Duration = Duration::from_secs(2);

/// What a killed process still takes to be gone.
const DIES: Duration = Duration::from_secs(2);

/// Runs its arguments, and ends with them. It waits on a pipe from this process, which closes however this process ends, and
/// then takes the app along: an app nobody sees would hold some 400 MB for good.
const WARDEN: &str = r#"{ "$@"; kill -KILL $$; } & read -r _; kill -KILL 0"#;

pub struct Cli {
    program: PathBuf,
}

fn user_home() -> Option<PathBuf> {
    let named = std::env::var_os("ANDROID_USER_HOME").filter(|home| !home.is_empty()).map(PathBuf::from);
    named.or_else(|| std::env::home_dir().map(|home| home.join(".android")))
}

/// The SDK's old `tools` directory had an `android` of its own, which is another program.
fn is_retired(directory: &Path) -> bool {
    std::fs::read_to_string(directory.join("source.properties"))
        .is_ok_and(|properties| properties.lines().any(|line| line.replace(' ', "") == "Pkg.Path=tools"))
}

fn program() -> Option<PathBuf> {
    let runs = |path: &PathBuf| std::fs::metadata(path).is_ok_and(|seen| seen.is_file() && seen.permissions().mode() & 0o111 != 0);
    std::env::split_paths(&std::env::var_os("PATH")?).filter(|directory| !is_retired(directory)).map(|directory| directory.join("android")).find(runs)
}

/// The versions of apksim the CLI has downloaded.
fn packs() -> Vec<String> {
    let Some(home) = user_home() else { return Vec::new() };
    let entries = std::fs::read_dir(home.join("cli").join("packs")).into_iter().flatten().flatten();
    entries.filter(|entry| entry.path().join("apksim").is_dir()).filter_map(|entry| entry.file_name().into_string().ok()).collect()
}

/// What `list --json` says of an app.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    package_name: String,
    version_name: Option<String>,
    label: Option<String>,
}

/// What a finished command wrote.
struct Said {
    success: bool,
    output: String,
    errors: String,
}

impl Said {
    /// The line that says how it went. The rest is the engine's log.
    fn verdict(&self) -> Option<&str> {
        self.output.lines().chain(self.errors.lines()).map(str::trim).find(|line| line.starts_with("Failure") || line.starts_with("Error"))
    }
}

impl Cli {
    /// The CLI fetches apksim when it is first asked for, which is a download nobody asked a test for. So a missing one is a
    /// failure here.
    pub fn find(call: &Call) -> Outcome<Self> {
        let program = program().ok_or_else(|| {
            DriverFailure::engine(format!("{}: the `android` command is not on PATH, which apksim comes with", call.label()))
                .with_hint("install the Android CLI from https://developer.android.com/tools/agents/android-cli")
        })?;
        if packs().is_empty() {
            return Err(DriverFailure::engine(format!("{}: the Android CLI has not downloaded apksim yet", call.label()))
                .with_hint("run `ANDROID_CLI_APKSIM=1 android apksim -- instances` once"));
        }
        Ok(Self { program })
    }

    /// What `doctor` says of it.
    pub fn describe(&self) -> String {
        format!("{} has apksim {}", self.program.display(), packs().join(", "))
    }

    fn command(&self) -> Command {
        let mut command = quiet(&self.program);
        command.env(FEATURE, "1").args(ARGUMENTS);
        command
    }

    /// Runs a command to its end. A cancelled one is killed with what it started.
    fn run(&self, arguments: &[&str], instance: &Instance, call: &Call) -> Outcome<Said> {
        call.check()?;
        let mut command = self.command();
        command.args(arguments).args(["--instance", &instance.name]).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
        let mut child = command.spawn().map_err(|error| self.not_run(&error, call))?;
        let drain = |stream: Option<Box<dyn Read + Send>>| {
            std::thread::spawn(move || {
                let mut bytes = Vec::new();
                let _ = stream.map(|mut stream| stream.read_to_end(&mut bytes));
                String::from_utf8_lossy(&bytes).into_owned()
            })
        };
        let output = drain(child.stdout.take().map(|stream| Box::new(stream) as _));
        let errors = drain(child.stderr.take().map(|stream| Box::new(stream) as _));
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => call.wait(POLL).inspect_err(|_| kill_group(&mut child))?,
                Err(error) => {
                    kill_group(&mut child);
                    return Err(self.not_run(&error, call));
                }
            }
        };
        let text = |reader: std::thread::JoinHandle<String>| reader.join().unwrap_or_default();
        Ok(Said { success: status.success(), output: text(output), errors: text(errors) })
    }

    fn not_run(&self, error: &std::io::Error, call: &Call) -> DriverFailure {
        DriverFailure::engine(format!("{}: could not run {}: {error}", call.label(), self.program.display()))
    }

    /// Installs an APK, and answers with its package.
    pub fn install(&self, apk: &str, instance: &Instance, call: &Call) -> Outcome<String> {
        let said = self.run(&["install", apk], instance, call).map_err(DriverFailure::delivered)?;
        let package = said.output.lines().find_map(|line| line.trim().strip_prefix("Success:")?.split_whitespace().next());
        if let Some(package) = package.filter(|_| said.success) {
            return Ok(package.to_owned());
        }
        let reason = said.verdict().unwrap_or("it gave no reason");
        Err(DriverFailure::engine(format!("{}: apksim did not install {apk}: {reason}", call.label())).delivered())
    }

    pub fn uninstall(&self, package: &str, instance: &Instance, call: &Call) -> Outcome<()> {
        let said = self.run(&["uninstall", package], instance, call).map_err(DriverFailure::delivered)?;
        if said.success {
            return Ok(());
        }
        let reason = said.verdict().unwrap_or("it gave no reason");
        Err(DriverFailure::engine(format!("{}: apksim did not remove {package}: {reason}", call.label())).delivered())
    }

    pub fn list(&self, instance: &Instance, call: &Call) -> Outcome<Vec<InstalledAppInfo>> {
        let said = self.run(&["list", "--json"], instance, call)?;
        let apps: Vec<Listed> = serde_json::from_str(said.output.trim())
            .map_err(|_| DriverFailure::engine(format!("{}: apksim did not list its apps: {}", call.label(), said.verdict().unwrap_or("it gave no reason"))))?;
        let info = |app: Listed| InstalledAppInfo { bundle_id: app.package_name, name: app.label, version: app.version_name, system: false };
        Ok(apps.into_iter().map(info).collect())
    }

    /// Starts an app in an engine of its own. The engine writes every text that is typed to its output, so that goes nowhere.
    pub fn start(&self, package: &str, options: &[&str], extras: &[String], instance: &Instance, call: &Call) -> Outcome<Engine> {
        call.check()?;
        let mut command = quiet("/bin/sh");
        command.args(["-c", WARDEN, "e2e-apksim"]).arg(&self.program).args(ARGUMENTS).stdin(Stdio::piped());
        // Settings of the user's own could open a window or keep a log.
        command.env(FEATURE, "1").env("DROIDSIM_CONFIG", "none").args(["run", package, "--instance", &instance.name, "--headless"]).args(options);
        if !extras.is_empty() {
            command.arg("--").args(extras);
        }
        // SAFETY: between fork and exec it only calls `setsid`, which is async-signal-safe.
        unsafe {
            command.pre_exec(|| {
                // Away from the terminal, whose Ctrl-C is not for the app, and in a group that a kill reaches whole.
                if libc::setsid() == -1 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
            });
        }
        command.spawn().map(Engine).map_err(|error| self.not_run(&error, call))
    }
}

fn kill_group(child: &mut Child) {
    // SAFETY: the child is not reaped yet, so its id, which is its group's too, is no other process's.
    unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
    let _ = child.wait();
}

/// An engine this process started: the warden, the CLI, and the app under it. It ends with this value.
pub struct Engine(Child);

impl Engine {
    /// Whether it ended by itself. The child is left to reap: until then its id, and its group's, is no other process's.
    pub fn has_ended(&self) -> bool {
        // SAFETY: a siginfo is plain data, and `waitid` writes nothing but it.
        unsafe {
            let mut seen: libc::siginfo_t = std::mem::zeroed();
            let asked = libc::waitid(libc::P_PID, self.0.id(), &mut seen, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT);
            asked != 0 || seen.si_pid() != 0
        }
    }

    /// Asks it to end, and kills what is left after a while.
    pub fn stop(self, instance: &Instance, call: &Call) {
        let asked = Call::new(call.label(), QUITS, crate::CancelToken::default());
        // The answer may not come, as the engine ends on it.
        let _ = instance.control().act("quit", &asked);
        while !self.has_ended() && asked.wait(POLL).is_ok() {}
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        kill_group(&mut self.0);
    }
}

/// Ends an engine this process did not start. It is asked and never killed: nobody said that it may be lost.
pub fn quit(instance: &Instance, call: &Call) -> Outcome<()> {
    let control = instance.control();
    let asked = Instant::now();
    // One that hangs does not answer, and one that ends may not either. Whether it listens says which it was.
    let _ = control.act("quit", &within(call, QUITS));
    call.check().map_err(DriverFailure::delivered)?;
    while control.listens() {
        if asked.elapsed() >= QUITS + DIES {
            return Err(DriverFailure::engine(format!("{}: the app that runs in {} does not end", call.label(), super::id_of(&instance.name)))
                .with_hint("something else started it: end it there")
                .delivered());
        }
        call.wait(POLL).map_err(DriverFailure::delivered)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::android::adb::tests::call;

    /// A CLI whose app says which process it is, and then never ends by itself.
    fn started(directory: &Path) -> (Engine, libc::pid_t) {
        std::fs::create_dir_all(directory).unwrap();
        let (program, says) = (directory.join("android"), directory.join("pid"));
        std::fs::write(&program, format!("#!/bin/sh\necho $$ > '{0}.part' && mv '{0}.part' '{0}'\nexec sleep 600\n", says.display())).unwrap();
        std::fs::set_permissions(&program, PermissionsExt::from_mode(0o755)).unwrap();
        let instance = Instance { name: "demo".into(), directory: directory.to_owned() };
        let engine = Cli { program }.start("dev.app", &[], &[], &instance, &call(30_000)).unwrap();
        let waiting = call(30_000);
        let pid = loop {
            if let Ok(pid) = std::fs::read_to_string(&says) {
                break pid.trim().parse().unwrap();
            }
            waiting.wait(POLL).expect("the app starts");
        };
        std::fs::remove_file(says).unwrap();
        (engine, pid)
    }

    fn wait_until_gone(pid: libc::pid_t) {
        let waiting = call(30_000);
        // SAFETY: signal zero only asks whether the process is there.
        while unsafe { libc::kill(pid, 0) } == 0 {
            waiting.wait(POLL).expect("the app ends");
        }
    }

    #[test]
    fn an_app_ends_with_its_session_and_with_the_process_that_started_it() {
        let directory = std::env::temp_dir().join(format!("e2e-apksim-cli-{}", std::process::id()));
        let (engine, pid) = started(&directory);
        assert!(!engine.has_ended());
        drop(engine);
        wait_until_gone(pid);

        let (mut engine, pid) = started(&directory);
        // All that is left of a process that was killed: its end of the pipe closes.
        drop(engine.0.stdin.take());
        wait_until_gone(pid);
        drop(engine);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
