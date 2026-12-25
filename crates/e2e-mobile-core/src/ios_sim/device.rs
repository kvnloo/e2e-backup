//! CoreSimulator, in process: the simulators of this Mac, their apps, and their settings.
//!
//! It is the framework `simctl` calls, so every method here does what the `simctl` command of its name does, without the
//! 100 ms and more that a new process costs.

use super::hid::SendRight;
use super::objc::*;
use crate::call::Call;
use crate::types::*;
use block2::RcBlock;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::AnyObject;
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSSize, NSString, NSURL};
use std::collections::BTreeMap;
use std::io::{ErrorKind, Read};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

const CORE_SIMULATOR: &str = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator";

/// How often a wait looks for a cancel, and a poll at the device.
pub const TICK: Duration = Duration::from_millis(25);

/// How long a service that was ended takes to start again.
pub const SERVICE_STARTS: Duration = Duration::from_millis(300);

const SHUTDOWN: u64 = 1;
const BOOTED: u64 = 3;

/// Holds SpringBoard's process id once it took over the screen.
const HOME_SCREEN_UP: &str = "com.apple.springboard.finishedstartup";

const DEFAULTS: &str = "usr/bin/defaults";

/// The settings all apps share, as `defaults` names them.
const GLOBAL_DOMAIN: &str = "-g";

/// The developer directory that `xcrun` uses.
pub fn developer_dir() -> String {
    let chosen = std::env::var("DEVELOPER_DIR").ok().filter(|path| !path.is_empty());
    let selected = || std::fs::read_link("/var/db/xcode_select_link").ok().map(|path| path.to_string_lossy().into_owned());
    let chosen = chosen.or_else(selected).unwrap_or_else(|| "/Applications/Xcode.app/Contents/Developer".into());
    // `DEVELOPER_DIR` may name the app itself, as `xcrun` allows.
    let inside = Path::new(&chosen).join("Contents/Developer");
    if inside.is_dir() { inside.to_string_lossy().into_owned() } else { chosen }
}

/// The default device set: what Xcode's Devices window and `simctl list` show.
pub struct Simulators(Shared<Id>);

impl Simulators {
    pub fn connect() -> Outcome<Self> {
        load(CORE_SIMULATOR).map_err(|failure| failure.with_hint("install Xcode, open it once, and let it install its components"))?;
        guard("CoreSimulator", || {
            let class = class(c"SimServiceContext")?;
            let directory = ns(&developer_dir());
            let mut error = NIL;
            let context: Option<Id> = unsafe { msg_send![class, sharedServiceContextForDeveloperDir: &*directory, error: &mut error] };
            let context = some_or(context, "CoreSimulator could not start", error)?;
            let set: Option<Id> = unsafe { msg_send![&*context, defaultDeviceSetWithError: &mut error] };
            Ok(Self(Shared(some_or(set, "CoreSimulator could not list its devices", error)?)))
        })
        .map_err(|failure| failure.with_hint("check `xcode-select -p`, and that `xcrun simctl list devices` works"))
    }

    /// The iPhones, iPads, and Apple TVs whose runtime is installed.
    pub fn devices(&self) -> Outcome<Vec<Device>> {
        guard("listing the simulators", || {
            let devices: Retained<NSArray<AnyObject>> = unsafe { msg_send![&*self.0.0, availableDevices] };
            Ok(devices.iter().map(Device::new).filter(|device| device.family().is_some()).collect())
        })
    }

    pub fn find(&self, udid: &str) -> Outcome<Device> {
        let missing = || {
            DriverFailure::invalid_config(format!("no iOS simulator has the id {udid}"))
                .with_hint("list the simulators with `xcrun simctl list devices available`")
        };
        self.devices()?.into_iter().find(|device| device.udid().eq_ignore_ascii_case(udid)).ok_or_else(missing)
    }
}

/// The families this backend drives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Family {
    Phone,
    Pad,
    Tv,
}

fn family_of(product_family: i16) -> Option<Family> {
    match product_family {
        1 => Some(Family::Phone),
        2 => Some(Family::Pad),
        3 => Some(Family::Tv),
        _ => None,
    }
}

/// An installed app, and where its files are on this Mac.
pub struct App {
    pub info: InstalledAppInfo,
    pub data: Option<PathBuf>,
    pub groups: Vec<PathBuf>,
}

pub struct Device(Shared<Id>);

impl Clone for Device {
    fn clone(&self) -> Self {
        Self::new(self.0.0.clone())
    }
}

impl Device {
    fn new(object: Id) -> Self {
        Self(Shared(object))
    }

    pub fn object(&self) -> &AnyObject {
        &self.0.0
    }

    pub fn udid(&self) -> String {
        guarded(|| {
            let udid: Id = unsafe { msg_send![self.object(), UDID] };
            string_of(&udid, sel!(UUIDString)).unwrap_or_default()
        })
    }

    pub fn name(&self) -> String {
        string_of(self.object(), sel!(name)).unwrap_or_default()
    }

    fn device_type(&self) -> Option<Id> {
        guarded(|| unsafe { msg_send![self.object(), deviceType] })
    }

    fn runtime(&self) -> Option<Id> {
        guarded(|| unsafe { msg_send![self.object(), runtime] })
    }

    pub fn os_version(&self) -> Option<String> {
        string_of(&*self.runtime()?, sel!(versionString))
    }

    /// Such as `iOS 27.0 (24A434)`.
    pub fn runtime_name(&self) -> String {
        let Some(runtime) = self.runtime() else { return "no runtime".into() };
        let read = |selector| string_of(&runtime, selector).unwrap_or_default();
        format!("{} ({})", read(sel!(name)), read(sel!(buildVersionString)))
    }

    /// Where the simulator's system files are on this Mac.
    fn runtime_root(&self) -> Option<PathBuf> {
        string_of(&*self.runtime()?, sel!(root)).map(PathBuf::from)
    }

    /// What the system asks before a link leaves for another app, in every language it knows.
    pub fn link_prompts(&self) -> Vec<LinkPrompt> {
        let framework = self.runtime_root().map(|root| root.join("System/Library/Frameworks/CoreServices.framework"));
        let languages = framework.and_then(|framework| std::fs::read_dir(framework).ok()).into_iter().flatten().flatten();
        languages.filter_map(|language| plist::from_file(language.path().join("SchemeApproval.strings")).ok()).chain([LinkPrompt::english()]).collect()
    }

    pub fn family(&self) -> Option<Family> {
        let kind = self.device_type()?;
        family_of(guarded(|| unsafe { msg_send![&*kind, productFamilyID] }))
    }

    /// The screen held upright: its width and height in points, and the pixels of a point.
    pub fn screen(&self) -> Outcome<(ViewportSize, f64)> {
        guard("reading the screen size", || {
            let kind = self.device_type().ok_or_else(|| DriverFailure::engine("the simulator has no device type"))?;
            let size: NSSize = unsafe { msg_send![&*kind, mainScreenSize] };
            let scale: f32 = unsafe { msg_send![&*kind, mainScreenScale] };
            let scale = f64::from(scale);
            if scale < 1.0 || size.width < 1.0 || size.height < 1.0 {
                return Err(DriverFailure::engine(format!("the simulator reports a screen of {}x{} at {scale}", size.width, size.height)));
            }
            Ok((ViewportSize { width: size.width / scale, height: size.height / scale }, scale))
        })
    }

    fn state(&self) -> u64 {
        guarded(|| unsafe { msg_send![self.object(), state] })
    }

    pub fn is_booted(&self) -> bool {
        self.state() == BOOTED
    }

    /// Names one boot of the device, so a session notices a reboot under it: when it started, in milliseconds. The device
    /// also has a `bootSessionUUID`, but only in the process that booted it.
    pub fn boot_id(&self) -> Option<i64> {
        let started: Option<Id> = guarded(|| unsafe { msg_send![self.object(), lastBootedAt] });
        started.map(|started| guarded(|| -> f64 { unsafe { msg_send![&*started, timeIntervalSince1970] } })).map(|seconds| (seconds * 1000.0) as i64)
    }

    /// Whether the system finished starting, which `state` does not wait for, and neither does the boot status: it is about
    /// the data the system migrates, and the home screen comes seconds later.
    fn finished_boot(&self) -> bool {
        let migrated = guarded(|| {
            let status: Option<Id> = unsafe { msg_send![self.object(), bootStatus] };
            // A device that was up before this process connected may have no status to tell.
            status.is_none_or(|status| unsafe { msg_send![&*status, isTerminalStatus] })
        });
        migrated && (self.family() == Some(Family::Tv) || self.notify_state(HOME_SCREEN_UP).is_ok_and(|springboard| springboard != 0))
    }

    pub fn info(&self) -> DeviceInfo {
        DeviceInfo {
            id: self.udid(),
            name: self.name(),
            platform: Platform::Ios,
            kind: if self.family() == Some(Family::Tv) { DeviceKind::Tv } else { DeviceKind::Simulator },
            backend: DeviceBackend::IosSim,
            os_version: self.os_version(),
            booted: self.is_booted(),
        }
    }

    /// Boots the device, or waits out a boot that runs. `early` runs as soon as the device takes connections, long before
    /// the system finished starting.
    pub fn boot(&self, call: &Call, early: impl FnOnce(&Self)) -> Outcome<()> {
        // A device that is shutting down boots only once it is down.
        while !matches!(self.state(), SHUTDOWN | 2 | BOOTED) {
            call.wait(TICK)?;
        }
        if self.state() == SHUTDOWN {
            let options = dict(&[]);
            let booted = attempt!("booting the simulator", self.object(), bootWithOptions: &*options);
            if let Err(failure) = booted {
                // Another process may have booted it in between.
                if self.state() == SHUTDOWN {
                    return Err(failure);
                }
            }
        }
        while !self.is_booted() {
            call.wait(TICK)?;
        }
        early(self);
        while !self.finished_boot() {
            call.wait(TICK * 4)?;
        }
        Ok(())
    }

    /// The parts of the device this process can talk to: its displays, its input, its audio.
    pub fn io_descriptors(&self) -> Outcome<Vec<Id>> {
        guard("the simulator's IO ports", || {
            let io: Option<Id> = unsafe { msg_send![self.object(), io] };
            let io = io.ok_or_else(|| DriverFailure::engine("the simulator has no IO ports; is it booted?").retryable())?;
            let ports: Retained<NSArray<AnyObject>> = unsafe { msg_send![&*io, ioPorts] };
            Ok(ports.iter().filter_map(|port| unsafe { msg_send![&*port, descriptor] }).collect())
        })
    }

    /// The Mach port of a service that runs in the simulator. Each lookup adds a reference to it.
    pub fn lookup(&self, service: &str) -> Outcome<SendRight> {
        guard("looking up a simulator service", || {
            let mut error = NIL;
            let port: u32 = unsafe { msg_send![self.object(), lookup: &*ns(service), error: &mut error] };
            if port == 0 { Err(failure(&format!("the simulator has no {service}"), error)) } else { Ok(SendRight::new(port)) }
        })
    }

    // Apps.

    pub fn apps(&self) -> Outcome<Vec<App>> {
        guard("listing the apps", || {
            let mut error = NIL;
            let apps: Option<Retained<NSDictionary<AnyObject, AnyObject>>> = unsafe { msg_send![self.object(), installedAppsWithError: &mut error] };
            let apps = some_or(apps, "listing the apps", error)?;
            let (ids, infos) = apps.to_vecs();
            let read = |(id, info): (&Id, &Id)| Some(app(&id.downcast_ref::<NSString>()?.to_string(), as_dict(info)?));
            let mut found: Vec<App> = ids.iter().zip(&infos).filter_map(read).collect();
            found.sort_by(|a, b| a.info.bundle_id.cmp(&b.info.bundle_id));
            Ok(found)
        })
    }

    pub fn app(&self, bundle_id: &str) -> Outcome<App> {
        guard("reading an app", || {
            let mut error = NIL;
            let info: Option<Id> = unsafe { msg_send![self.object(), propertiesOfApplication: &*ns(bundle_id), error: &mut error] };
            let info = info
                .as_deref()
                .and_then(as_dict)
                .ok_or_else(|| DriverFailure::new(DriverErrorCode::AppNotInstalled, format!("{bundle_id} is not installed on {}", self.name())))?;
            Ok(app(bundle_id, info))
        })
    }

    pub fn install(&self, bundle: &Path) -> Outcome<()> {
        let url = file_url(&bundle.to_string_lossy());
        attempt!("installing the app", self.object(), installApplication: &*url, withOptions: &*dict(&[]))
    }

    pub fn uninstall(&self, bundle_id: &str) -> Outcome<()> {
        attempt!("uninstalling the app", self.object(), uninstallApplication: &*ns(bundle_id), withOptions: &*dict(&[]))
    }

    /// Starts the app, or brings a running one to the front, and answers its process id.
    pub fn launch(&self, bundle_id: &str, arguments: &[String], environment: &BTreeMap<String, String>, relaunch: bool) -> Outcome<i32> {
        guard("launching the app", || {
            let arguments = strings(arguments.iter().map(String::as_str));
            let values: Vec<_> = environment.values().map(|value| ns(value)).collect();
            let environment: Vec<(&str, &AnyObject)> = environment.keys().zip(&values).map(|(key, value)| (key.as_str(), &***value as &AnyObject)).collect();
            let environment = dict(&environment);
            let relaunch = number(relaunch);
            let options = dict(&[("arguments", &arguments), ("environment", &environment), ("terminate_running_process", &relaunch)]);
            let mut pid = 0i32;
            let mut error = NIL;
            let done = unsafe { msg_send![self.object(), launchApplicationWithID: &*ns(bundle_id), options: &*options, pid: &mut pid, error: &mut error] };
            ok_or(done, &format!("launching {bundle_id}"), error)?;
            Ok(pid)
        })
    }

    /// Ends the app. One that does not run is left as it is.
    pub fn terminate(&self, bundle_id: &str) -> Outcome<()> {
        match attempt!("ending the app", self.object(), terminateApplicationWithID: &*ns(bundle_id)) {
            Err(failure) if failure.message.contains("found nothing to terminate") => Ok(()),
            ended => ended,
        }
    }

    pub fn open_url(&self, url: &str) -> Outcome<()> {
        let parsed = NSURL::URLWithString(&ns(url)).ok_or_else(|| DriverFailure::invalid_argument(format!("\"{url}\" is not a URL")))?;
        // `LSApplicationWorkspaceErrorDomain` 115: no app claims the scheme.
        attempt!("opening the URL", self.object(), openURL: &*parsed).map_err(|failure| {
            if failure.message.contains("LSApplicationWorkspaceErrorDomain error 115") {
                return DriverFailure::invalid_argument(format!("no app on {} opens {url}", self.name()))
                    .with_hint("install the app that handles this kind of link");
            }
            failure
        })
    }

    /// Runs one of the simulator's own command line tools, such as `usr/bin/defaults`, and answers what it printed.
    pub fn run_tool(&self, tool: &str, arguments: &[&str], call: &Call) -> Outcome<String> {
        let path = self.runtime_root().ok_or_else(|| DriverFailure::engine("the simulator's runtime has no files"))?.join(tool);
        let path = path.to_string_lossy().into_owned();
        let failed = |error: std::io::Error| DriverFailure::engine(format!("{tool}: {error}"));
        let (mut output, sink) = std::io::pipe().map_err(failed)?;
        let (exited, exit) = mpsc::sync_channel(1);
        guard("running a simulator tool", || {
            let arguments = strings(std::iter::once(path.as_str()).chain(arguments.iter().copied()));
            let sink = NSNumber::new_i32(sink.as_raw_fd());
            let options = dict(&[("arguments", &arguments), ("environment", &dict(&[])), ("stdout", &sink)]);
            let on_exit = RcBlock::new(move |status: i32| {
                let _ = exited.try_send(status);
            });
            let mut pid = 0i32;
            let mut error = NIL;
            let done = unsafe {
                msg_send![self.object(), spawnWithPath: &*ns(&path), options: &*options, terminationQueue: queue(), terminationHandler: &*on_exit,
                    pid: &mut pid, error: &mut error]
            };
            ok_or(done, tool, error)
        })?;
        let status = loop {
            match exit.recv_timeout(TICK) {
                Ok(status) => break status,
                Err(mpsc::RecvTimeoutError::Timeout) => call.check()?,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(DriverFailure::engine(format!("{tool} was lost"))),
            }
        };
        // This process's copy of the write end would keep the read below from ending.
        drop(sink);
        if status != 0 {
            return Err(DriverFailure::engine(format!("{tool} failed with status {}", status >> 8)));
        }
        let mut text = String::new();
        output.read_to_string(&mut text).map_err(failed)?;
        Ok(text)
    }

    /// The process of one of the simulator's services, by its label.
    pub fn service_pid(&self, label: &str, call: &Call) -> Outcome<Option<i32>> {
        self.job_pid(|job| job == label, call)
    }

    /// The process of an app, whether or not it is in front.
    pub fn app_pid(&self, bundle_id: &str, call: &Call) -> Outcome<Option<i32>> {
        let prefix = format!("UIKitApplication:{bundle_id}[");
        self.job_pid(|job| job.starts_with(&prefix), call)
    }

    fn job_pid(&self, is_it: impl Fn(&str) -> bool, call: &Call) -> Outcome<Option<i32>> {
        let list = self.run_tool("bin/launchctl", &["list"], call)?;
        let row = list.lines().map(|line| line.split('\t').collect::<Vec<_>>()).find(|row| row.last().is_some_and(|job| is_it(job)));
        Ok(row.and_then(|row| row.first()?.parse().ok()))
    }

    /// Ends one of the simulator's services, by its label and the name of its process, and answers whether it did. The system
    /// starts it again when it is needed, which takes it `SERVICE_STARTS`.
    pub fn end_service(&self, label: &str, process: &str, call: &Call) -> Outcome<bool> {
        call.check()?;
        let pid = self.service_pid(label, call)?;
        pid.map_or(Ok(false), |pid| end_process(pid, process, call))
    }

    /// Empties the app's containers, which must not be running. The files of its preferences go through `defaults`,
    /// since the simulator's preferences daemon would write its copy back.
    pub fn clear_data(&self, app: &App, call: &Call) -> Outcome<()> {
        let data = app.data.as_ref().ok_or_else(|| DriverFailure::unsupported(format!("{} keeps its data where it cannot be cleared", app.info.bundle_id)))?;
        for container in std::iter::once(data).chain(&app.groups) {
            let preferences = container.join("Library/Preferences");
            for file in children(&preferences)? {
                if file.extension().is_some_and(|extension| extension == "plist") {
                    // A file with no keys is refused, and removed with the others.
                    let _ = self.run_tool(DEFAULTS, &["delete", &file.to_string_lossy()], call);
                    call.check()?;
                }
            }
            for entry in children(container)? {
                if entry.file_name().is_none_or(|name| !KEPT_IN_CONTAINER.iter().any(|kept| name == *kept)) {
                    remove(&entry)?;
                }
            }
        }
        for directory in ["Documents", "Library/Preferences", "Library/Caches", "tmp"] {
            let directory = data.join(directory);
            std::fs::create_dir_all(&directory).map_err(|error| DriverFailure::engine(format!("{}: {error}", directory.display())))?;
        }
        Ok(())
    }

    // Settings.

    pub fn set_appearance(&self, appearance: Appearance) -> Outcome<()> {
        let style: i64 = match appearance {
            Appearance::Light => 1,
            Appearance::Dark => 2,
        };
        attempt!("setting the appearance", self.object(), setUIInterfaceStyle: style)
    }

    pub fn set_location(&self, to: &LocationParams) -> Outcome<()> {
        if !(to.latitude.abs() <= 90.0 && to.longitude.abs() <= 180.0) {
            return Err(DriverFailure::invalid_argument(format!("{}, {} is not a place on Earth", to.latitude, to.longitude)));
        }
        attempt!("setting the location", self.object(), setLocationWithLatitude: to.latitude, andLongitude: to.longitude)
    }

    /// The location service keeps the last place it was given, and answers it to apps for good, until it starts again.
    pub fn clear_location(&self, call: &Call) -> Outcome<()> {
        attempt_plain!("clearing the location", self.object(), clearSimulatedLocationWithError)?;
        if self.end_service("com.apple.locationd", "locationd", call)? { call.wait(SERVICE_STARTS) } else { Ok(()) }
    }

    /// Sets one of `privacy_services`.
    pub fn set_privacy(&self, service: &str, bundle_id: &str, state: PermissionState) -> Outcome<()> {
        let service = ns(service);
        match state {
            PermissionState::Reset => {
                attempt!("resetting a permission", self.object(), resetPrivacyAccessForService: &*service, bundleID: &*ns(bundle_id))
            }
            state => {
                let granted = state == PermissionState::Grant;
                attempt!("setting a permission", self.object(), setPrivacyAccessForService: &*service, bundleID: &*ns(bundle_id), granted: granted)
            }
        }
    }

    pub fn reset_keychain(&self) -> Outcome<()> {
        attempt_plain!("resetting the keychain", self.object(), resetKeychainWithError)
    }

    /// Whether key events come from a keyboard on the desk. Without one, the system shows the software keyboard, and does
    /// not capitalize what the keys type.
    pub fn set_hardware_keyboard(&self, attached: bool) -> Outcome<()> {
        attempt!("setting the hardware keyboard", self.object(), setHardwareKeyboardEnabled: attached, keyboardType: 0u8)
    }

    /// A time, full signal, and a full battery in the status bar, until `clear_status_bar`.
    pub fn set_status_bar(&self) -> Outcome<()> {
        const WIFI_ACTIVE: u64 = 3;
        const CELLULAR_ACTIVE: u64 = 3;
        const CHARGED: u64 = 2;
        attempt!("setting the status bar", self.object(), overrideStatusBarTimeString: &*ns("9:41"))?;
        attempt!("setting the status bar", self.object(), overrideStatusBarWiFiMode: WIFI_ACTIVE, bars: 3u64)?;
        attempt!("setting the status bar", self.object(), overrideStatusBarCellularMode: CELLULAR_ACTIVE, operatorName: &*ns(""), bars: 4u64)?;
        attempt!("setting the status bar", self.object(), overrideStatusBarBatteryState: CHARGED, batteryLevel: 100u64, showNotCharging: false)
    }

    pub fn clear_status_bar(&self) -> Outcome<()> {
        attempt!("clearing the status bar", self.object(), clearStatusBarOverrides: u64::MAX)
    }

    /// Posts a Darwin notification inside the simulator.
    pub fn post(&self, name: &str) -> Outcome<()> {
        attempt!("posting a notification", self.object(), postDarwinNotification: &*ns(name))
    }

    pub fn set_notify_state(&self, name: &str, state: u64) -> Outcome<()> {
        attempt!("setting a notification's state", self.object(), darwinNotificationSetState: state, name: &*ns(name))
    }

    pub fn notify_state(&self, name: &str) -> Outcome<u64> {
        guard("reading a notification's state", || {
            let mut state = 0u64;
            let mut error = NIL;
            let done = unsafe { msg_send![self.object(), darwinNotificationGetState: &mut state, name: &*ns(name), error: &mut error] };
            ok_or(done, name, error)?;
            Ok(state)
        })
    }

    pub fn enroll_biometrics(&self, enrolled: bool) -> Outcome<()> {
        const ENROLLMENT: &str = "com.apple.BiometricKit.enrollmentChanged";
        self.set_notify_state(ENROLLMENT, enrolled.into())?;
        self.post(ENROLLMENT)
    }

    /// Whether the device type lists the capability, such as `biometric` hardware of one kind.
    pub fn has_capability(&self, name: &str) -> Option<bool> {
        let kind = self.device_type()?;
        guarded(|| {
            let all: Option<Id> = unsafe { msg_send![&*kind, capabilities] };
            let all = all?;
            let all = as_dict(&all)?;
            let listed = entry(all, "capabilities");
            let listed = listed.as_deref().and_then(as_dict).unwrap_or(all);
            Some(entry(listed, name)?.downcast_ref::<NSNumber>()?.as_bool())
        })
    }

    /// The device's language and region as `defaults` writes them, or `None` for one that was never set.
    pub fn locale(&self, call: &Call) -> Outcome<LocaleSetting> {
        // `defaults` fails for a key that is not there.
        let read = |key| {
            let text = self.run_tool(DEFAULTS, &["read", GLOBAL_DOMAIN, key], call).ok();
            call.check().map(|()| text.map(|text| text.trim().to_owned()).filter(|text| !text.is_empty()))
        };
        Ok(LocaleSetting { languages: read("AppleLanguages")?, region: read("AppleLocale")? })
    }

    pub fn set_locale(&self, setting: &LocaleSetting, call: &Call) -> Outcome<()> {
        for (key, value) in [("AppleLanguages", &setting.languages), ("AppleLocale", &setting.region)] {
            match value {
                Some(value) => self.run_tool(DEFAULTS, &["write", GLOBAL_DOMAIN, key, value], call).map(drop)?,
                None => {
                    // Refused when the key is not there, which is what was asked for.
                    let _ = self.run_tool(DEFAULTS, &["delete", GLOBAL_DOMAIN, key], call);
                    call.check()?;
                }
            }
        }
        Ok(())
    }

    /// Stops the system from changing what is typed: `"` into a curly quote, `--` into a dash, two spaces into a period,
    /// a word into another. These are switches of Settings > General > Keyboard, and stay off after the session. The lesson
    /// "Speed up your typing", which covers the first keyboard a simulator shows, counts as seen.
    pub fn set_literal_typing(&self, call: &Call) -> Outcome<()> {
        const DOMAIN: &str = "com.apple.keyboard.preferences";
        const SWITCHES: [&str; 6] = [
            "KeyboardAutocorrection",
            "KeyboardAutocapitalization",
            "KeyboardPeriodShortcut",
            "KeyboardPrediction",
            "SmartQuotesEnabled",
            "SmartDashesEnabled",
        ];
        const LESSON_SEEN: &str = "DidShowContinuousPathIntroduction";
        if self.switches(DOMAIN, &SWITCHES) == [Some(false); 6] && self.switches(DOMAIN, &[LESSON_SEEN]) == [Some(true)] {
            return Ok(());
        }
        for (key, value) in SWITCHES.map(|key| (key, "NO")).into_iter().chain([(LESSON_SEEN, "YES")]) {
            self.run_tool(DEFAULTS, &["write", DOMAIN, key, "-bool", value], call)?;
        }
        self.post("AppleKeyboardsPreferencesChangedNotification")?;
        self.post("AppleKeyboardsSettingsChangedNotification")
    }

    /// Lets the apps that start from now on tell all they show. A test runner of Xcode's turns the first switch off when it
    /// ends, for all apps, also while this session runs. The second it turns on and leaves so: without it, some of Apple's
    /// own screens, such as the switches in Settings, have rows with no name and no state.
    pub fn keep_accessible(&self, call: &Call) -> Outcome<()> {
        const DOMAIN: &str = "com.apple.Accessibility";
        for key in accessibility_to_turn_on(&self.switches(DOMAIN, &[ACCESSIBLE, AUTOMATED])) {
            self.run_tool(DEFAULTS, &["write", DOMAIN, key, "-bool", "YES"], call)?;
        }
        Ok(())
    }

    /// The switches of a domain as its file has them, or `None` for one that was never set. Empty when the read failed.
    fn switches(&self, domain: &str, keys: &[&str]) -> Vec<Option<bool>> {
        guarded(|| {
            let url = file_url(&format!("{}/Library/Preferences/{domain}.plist", string_of(self.object(), sel!(dataPath)).unwrap_or_default()));
            let set: Option<Id> = unsafe { msg_send![class!(NSDictionary), dictionaryWithContentsOfURL: &*url] };
            let is_on = |key: &&str| Some(as_dict(set.as_deref()?).and_then(|set| entry(set, key))?.downcast_ref::<NSNumber>()?.as_bool());
            keys.iter().map(is_on).collect()
        })
    }

    /// Turns the device, as Simulator's Device > Rotate does: a Purple event to SpringBoard's workspace port.
    pub fn rotate(&self, to: Orientation) -> Outcome<()> {
        let port = self.lookup("PurpleWorkspacePort")?;
        super::hid::send_mach(&mut rotation_message(port.name(), to), ROTATION_SIZE)
    }
}

const ACCESSIBLE: &str = "ApplicationAccessibilityEnabled";
const AUTOMATED: &str = "AutomationEnabled";

/// Which of the two to turn on, by how `ACCESSIBLE` and `AUTOMATED` are set. The first is on unless something turned it off.
fn accessibility_to_turn_on(set: &[Option<bool>]) -> impl Iterator<Item = &'static str> {
    let is = |at: usize| set.get(at).copied().flatten();
    [(ACCESSIBLE, is(0) == Some(false)), (AUTOMATED, is(1) != Some(true))].into_iter().filter_map(|(key, is_off)| is_off.then_some(key))
}

const ROTATION_SIZE: u32 = 0x6c;

fn rotation_message(port: u32, to: Orientation) -> [u32; 28] {
    const COPY_SEND: u32 = 0x13;
    const GS_EVENT: u32 = 0x7b;
    const ORIENTATION_CHANGED: u32 = 50;
    const FROM_HOST: u32 = 0x2_0000;
    let mut message = [0; 28];
    message[0] = COPY_SEND;
    message[1] = ROTATION_SIZE;
    message[2] = port;
    message[5] = GS_EVENT;
    message[6] = ORIENTATION_CHANGED | FROM_HOST;
    message[0x48 / 4] = 4;
    // `UIDeviceOrientation`.
    message[0x4c / 4] = match to {
        Orientation::Portrait => 1,
        Orientation::PortraitUpsideDown => 2,
        Orientation::LandscapeLeft => 3,
        Orientation::LandscapeRight => 4,
    };
    message
}

/// What the container manager keeps in a container, not the app.
const KEPT_IN_CONTAINER: [&str; 2] = [".com.apple.mobile_container_manager.metadata.plist", "SystemData"];

fn children(directory: &Path) -> Outcome<Vec<PathBuf>> {
    let failed = |error: std::io::Error| DriverFailure::engine(format!("{}: {error}", directory.display()));
    // An app may have put a link in place of its directory, and what it points at is not the app's.
    match std::fs::symlink_metadata(directory) {
        Ok(found) if found.is_dir() => {}
        Ok(_) => return Ok(Vec::new()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(failed(error)),
    }
    std::fs::read_dir(directory).map_err(failed)?.map(|entry| entry.map(|entry| entry.path()).map_err(failed)).collect()
}

fn remove(path: &Path) -> Outcome<()> {
    let is_directory = std::fs::symlink_metadata(path).is_ok_and(|found| found.is_dir());
    let removed = if is_directory { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
    match removed {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(DriverFailure::engine(format!("{}: {error}", path.display()))),
        _ => Ok(()),
    }
}

fn app(bundle_id: &str, info: &Dict) -> App {
    let text = |key| entry_text(info, key).filter(|text| !text.is_empty());
    let path = |value: Id| path_of(&value).map(PathBuf::from);
    let groups = entry(info, "GroupContainers");
    let groups = groups.as_deref().and_then(as_dict).map(|groups| groups.to_vecs().1).unwrap_or_default();
    App {
        info: InstalledAppInfo {
            bundle_id: bundle_id.to_owned(),
            name: text("CFBundleDisplayName").or_else(|| text("CFBundleName")),
            version: text("CFBundleShortVersionString").or_else(|| text("CFBundleVersion")),
            system: text("ApplicationType").is_some_and(|kind| kind != "User"),
        },
        data: entry(info, "DataContainer").and_then(path),
        groups: groups.into_iter().filter_map(path).collect(),
    }
}

/// The texts of one language for the question whether to open a link, in which `%@` is the name of an app.
#[derive(serde::Deserialize)]
pub struct LinkPrompt {
    #[serde(rename = "SCHEME_APPROVAL_PROMPT_TITLE_NO_SOURCE")]
    pub title: String,
    #[serde(rename = "SCHEME_APPROVAL_PROMPT_TITLE")]
    pub title_with_source: String,
    #[serde(rename = "SCHEME_APPROVAL_OPEN_BUTTON")]
    pub open: String,
}

impl LinkPrompt {
    pub fn english() -> Self {
        Self { title: "Open in “%@”?".into(), title_with_source: "“%@” wants to open “%@”".into(), open: "Open".into() }
    }
}

/// `AppleLanguages` and `AppleLocale`, each as the property list text `defaults` reads and writes.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LocaleSetting {
    pub languages: Option<String>,
    pub region: Option<String>,
}

impl LocaleSetting {
    /// From a BCP 47 tag: `zh-Hans-CN` is the language `zh-Hans-CN` in the region `zh-Hans_CN`.
    pub fn from_tag(tag: &str) -> Outcome<Self> {
        let parts: Vec<&str> = tag.split('-').collect();
        let word = |part: &&str| !part.is_empty() && part.len() <= 8 && part.chars().all(|char| char.is_ascii_alphanumeric());
        if parts.len() > 3 || !parts.iter().all(word) || !parts[0].chars().all(|char| char.is_ascii_alphabetic()) {
            return Err(DriverFailure::invalid_argument(format!("\"{tag}\" is not a language tag such as fr-FR")));
        }
        let is_region = |part: &str| part.len() == 2 || (part.len() == 3 && part.bytes().all(|byte| byte.is_ascii_digit()));
        let region = match parts.split_last() {
            Some((last, language)) if !language.is_empty() && is_region(last) => format!("{}_{last}", language.join("-")),
            _ => tag.to_owned(),
        };
        Ok(Self { languages: Some(format!("(\"{tag}\")")), region: Some(region) })
    }

    /// The BCP 47 tag of the region setting, whose extensions (`en_US@rg=plzzzz`) have no place in one.
    pub fn tag(&self) -> Option<String> {
        let region = self.region.as_deref()?;
        let region = region.split('@').next().unwrap_or(region);
        Some(region.replace('_', "-")).filter(|tag| !tag.is_empty())
    }
}

/// The names CoreSimulator knows a permission by. `simctl`'s short ones are refused.
pub fn privacy_services(permission: Permission) -> Outcome<&'static [&'static str]> {
    const ALL: [&str; 12] = [
        "kTCCServiceCamera",
        "kTCCServiceMicrophone",
        "kTCCServicePhotos",
        "kTCCServicePhotosAdd",
        "kTCCServiceAddressBook",
        "kTCCServiceCalendar",
        "kTCCServiceReminders",
        "kTCCServiceMotion",
        "kTCCServiceSiri",
        "kTCCServiceMediaLibrary",
        "__CoreLocationWhenInUse",
        "__CoreLocationAlways",
    ];
    Ok(match permission {
        // `Always` alone: CoreLocation keeps one answer, and the last one set is it.
        Permission::All => const { &[ALL[0], ALL[1], ALL[2], ALL[3], ALL[4], ALL[5], ALL[6], ALL[7], ALL[8], ALL[9], ALL[11]] },
        Permission::Camera => &["kTCCServiceCamera"],
        Permission::Microphone => &["kTCCServiceMicrophone"],
        Permission::Photos => &["kTCCServicePhotos", "kTCCServicePhotosAdd"],
        Permission::Contacts => &["kTCCServiceAddressBook"],
        Permission::Calendar => &["kTCCServiceCalendar"],
        Permission::Reminders => &["kTCCServiceReminders"],
        Permission::Motion => &["kTCCServiceMotion"],
        Permission::Siri => &["kTCCServiceSiri"],
        Permission::MediaLibrary => &["kTCCServiceMediaLibrary"],
        Permission::Location => &["__CoreLocationAlways"],
        Permission::Notifications => {
            return Err(DriverFailure::unsupported("an iOS simulator cannot set the notifications permission")
                .with_hint("let the app ask, and answer its prompt with context.alert('accept') or context.alert('dismiss')"));
        }
    })
}

/// A build to install, unpacked when it came as an `.ipa`.
pub struct Build {
    pub bundle: PathBuf,
    pub bundle_id: String,
    unpacked: Option<PathBuf>,
}

impl Build {
    pub fn open(path: &str, call: &Call) -> Outcome<Self> {
        let path = Path::new(path);
        if !path.is_absolute() {
            return Err(DriverFailure::invalid_argument(format!("{} is not an absolute path", path.display())));
        }
        if !path.exists() {
            return Err(DriverFailure::invalid_argument(format!("there is no build at {}", path.display())));
        }
        let mut build = Self { bundle: path.to_owned(), bundle_id: String::new(), unpacked: None };
        match path.extension().and_then(|extension| extension.to_str()) {
            Some("app") => {}
            Some("ipa") => {
                let directory = std::env::temp_dir().join(format!("e2e-ipa-{}-{}", std::process::id(), uptime_ns()));
                build.unpacked = Some(directory.clone());
                build.bundle = unpack(path, &directory, call)?;
            }
            _ => return Err(DriverFailure::invalid_argument(format!("{} is neither an .app nor an .ipa", path.display()))),
        }
        let info = bundle_info(&build.bundle).ok_or_else(|| DriverFailure::invalid_argument(format!("{} has no Info.plist", path.display())))?;
        if info.platforms.iter().all(|platform| !platform.ends_with("Simulator")) && !info.platforms.is_empty() {
            return Err(DriverFailure::invalid_argument(format!("{} is built for {}, not for a simulator", path.display(), info.platforms.join(", ")))
                .with_hint("build it with `-sdk iphonesimulator`"));
        }
        build.bundle_id = info.bundle_id;
        Ok(build)
    }
}

impl Drop for Build {
    fn drop(&mut self) {
        if let Some(directory) = &self.unpacked {
            let _ = std::fs::remove_dir_all(directory);
        }
    }
}

fn unpack(archive: &Path, into: &Path, call: &Call) -> Outcome<PathBuf> {
    let failed = |error: std::io::Error| DriverFailure::engine(format!("could not unpack {}: {error}", archive.display()));
    let mut ditto = std::process::Command::new("/usr/bin/ditto").arg("-xk").arg(archive).arg(into).spawn().map_err(failed)?;
    let status = loop {
        if let Some(status) = ditto.try_wait().map_err(failed)? {
            break status;
        }
        if let Err(failure) = call.wait(TICK) {
            let _ = ditto.kill();
            let _ = ditto.wait();
            return Err(failure);
        }
    };
    let unpacked = if status.success() { children(&into.join("Payload"))? } else { Vec::new() };
    unpacked
        .into_iter()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"))
        .ok_or_else(|| DriverFailure::invalid_argument(format!("{} holds no app", archive.display())))
}

pub struct BundleInfo {
    pub bundle_id: String,
    pub name: Option<String>,
    platforms: Vec<String>,
}

/// What an `.app` says about itself.
pub fn bundle_info(bundle: &Path) -> Option<BundleInfo> {
    guarded(|| {
        let url = file_url(&bundle.join("Info.plist").to_string_lossy());
        let info: Option<Id> = unsafe { msg_send![class!(NSDictionary), dictionaryWithContentsOfURL: &*url] };
        let info = info?;
        let info = as_dict(&info)?;
        let platforms = entry(info, "CFBundleSupportedPlatforms");
        let platforms = platforms.as_deref().and_then(|list| list.downcast_ref::<NSArray>());
        Some(BundleInfo {
            bundle_id: entry_text(info, "CFBundleIdentifier")?,
            name: entry_text(info, "CFBundleDisplayName").or_else(|| entry_text(info, "CFBundleName")),
            platforms: platforms.map(|list| list.iter().filter_map(|item| Some(item.downcast_ref::<NSString>()?.to_string())).collect()).unwrap_or_default(),
        })
    })
}

/// The bundle a process runs from. A simulator's processes are this Mac's own.
pub fn bundle_of_process(pid: i32) -> Option<PathBuf> {
    let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    path.truncate(usize::try_from(length).ok().filter(|length| *length > 0)?);
    let path = PathBuf::from(String::from_utf8(path).ok()?);
    path.ancestors().find(|directory| directory.extension().is_some_and(|extension| extension == "app")).map(Path::to_owned)
}

pub fn process_name(pid: i32) -> Option<String> {
    let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    path.truncate(usize::try_from(length).ok().filter(|length| *length > 0)?);
    Path::new(std::str::from_utf8(&path).ok()?).file_name()?.to_str().map(str::to_owned)
}

/// Ends a process that still has this name, unless the call ended first, and answers whether it did.
fn end_process(pid: i32, name: &str, call: &Call) -> Outcome<bool> {
    let is_it = process_name(pid).is_some_and(|now| now == name);
    call.check()?;
    Ok(is_it && unsafe { libc::kill(pid, libc::SIGKILL) == 0 })
}

pub fn is_running(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Gives a process `limit` to end by itself, and answers whether it did.
pub fn ends_within(pid: i32, limit: Duration, call: &Call) -> Outcome<bool> {
    Ok(call.until(limit, TICK, || Ok((!is_running(pid)).then_some(())))?.is_some())
}

/// A new `NSUUID`, which names a callback of this process.
pub fn new_uuid() -> Id {
    let allocated: Allocated<AnyObject> = unsafe { msg_send![class!(NSUUID), alloc] };
    unsafe { msg_send![allocated, init] }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CancelToken;

    #[test]
    fn a_process_that_ends_a_moment_later_is_waited_for_and_one_that_stays_is_not() {
        let mut app = std::process::Command::new("/bin/cat").stdin(std::process::Stdio::piped()).spawn().expect("a process to end");
        let (input, pid) = (app.stdin.take(), i32::try_from(app.id()).expect("a pid"));
        let call = Call::new("setPermission", Duration::from_secs(60), CancelToken::default());
        assert_eq!(ends_within(pid, TICK, &call), Ok(false));
        let ending = std::thread::spawn(move || {
            drop(input);
            app.wait()
        });
        assert_eq!(ends_within(pid, Duration::from_secs(30), &call), Ok(true));
        ending.join().expect("the thread").expect("its end");
    }

    #[test]
    fn a_call_that_ended_or_another_process_gets_no_signal() {
        let mut sleeper = std::process::Command::new("/bin/sleep").arg("60").spawn().expect("a process to end");
        let pid = i32::try_from(sleeper.id()).expect("a pid");
        let (live, cancelled) = (CancelToken::default(), CancelToken::default());
        cancelled.cancel();
        let call = |token: &CancelToken| Call::new("openApp", Duration::from_secs(60), token.clone());
        let refused = end_process(pid, "sleep", &call(&cancelled));
        let other = end_process(pid, "CoreSimulatorBridge", &call(&live));
        let spared = sleeper.try_wait().expect("its state").is_none();
        let ended = end_process(pid, "sleep", &call(&live));
        let _ = sleeper.kill();
        let status = sleeper.wait().expect("it ends");
        assert_eq!(refused.expect_err("the call was cancelled").code, DriverErrorCode::Cancelled);
        assert_eq!((other, spared, ended), (Ok(false), true, Ok(true)));
        assert_eq!(std::os::unix::process::ExitStatusExt::signal(&status), Some(libc::SIGKILL));
    }

    #[test]
    fn accessibility_that_could_not_be_read_is_turned_on_where_it_is_off_by_default() {
        let on = |set: &[Option<bool>]| accessibility_to_turn_on(set).collect::<Vec<_>>();
        assert_eq!(on(&[]), [AUTOMATED], "the read failed");
        assert_eq!((on(&[None, None]), on(&[Some(false), Some(false)])), (vec![AUTOMATED], vec![ACCESSIBLE, AUTOMATED]));
        assert!(on(&[Some(true), Some(true)]).is_empty());
    }

    #[test]
    fn a_locale_tag_splits_into_a_language_and_a_region() {
        let region = |tag: &str| LocaleSetting::from_tag(tag).expect("a tag").region.expect("a region");
        assert_eq!(region("fr-FR"), "fr_FR");
        assert_eq!(region("zh-Hans-CN"), "zh-Hans_CN");
        assert_eq!(region("es-419"), "es_419");
        // A script is no region.
        assert_eq!(region("zh-Hant"), "zh-Hant");
        assert_eq!(region("ja"), "ja");
        for bad in ["", "fr_FR", "fr-", "\"; rm", "a-b-c-d"] {
            assert_eq!(LocaleSetting::from_tag(bad).expect_err(bad).code, DriverErrorCode::InvalidArgument, "{bad}");
        }
    }

    #[test]
    fn the_previous_locale_is_a_tag_that_can_be_set_again() {
        let set = |region: &str| LocaleSetting { languages: None, region: Some(region.into()) }.tag();
        assert_eq!(set("en_US@rg=plzzzz").as_deref(), Some("en-US"));
        assert_eq!(set("zh-Hans_CN").as_deref(), Some("zh-Hans-CN"));
        assert_eq!(LocaleSetting::default().tag(), None);
    }

    #[test]
    fn every_permission_but_notifications_has_a_full_service_name() {
        use Permission::*;
        for permission in [All, Camera, Microphone, Photos, Contacts, Calendar, Location, Reminders, Motion, Siri, MediaLibrary] {
            let services = privacy_services(permission).expect("a service");
            assert!(services.iter().all(|name| name.starts_with("kTCCService") || name.starts_with("__CoreLocation")), "{permission:?}: {services:?}");
        }
        let all = privacy_services(All).expect("services");
        for permission in [Camera, Microphone, Photos, Contacts, Calendar, Location, Reminders, Motion, Siri, MediaLibrary] {
            assert!(privacy_services(permission).expect("a service").iter().all(|name| all.contains(name)), "all leaves out {permission:?}");
        }
        let refused = privacy_services(Notifications).expect_err("a simulator refuses it");
        assert_eq!(refused.code, DriverErrorCode::UnsupportedCapability);
        assert!(refused.hint.is_some_and(|hint| hint.contains("alert")));
    }

    #[test]
    fn a_rotation_is_the_event_springboard_reads() {
        let message = rotation_message(0x1234, Orientation::LandscapeRight);
        assert_eq!((message[1], message[2], message[5]), (0x6c, 0x1234, 0x7b));
        assert_eq!((message[6], message[18], message[19]), (0x2_0032, 4, 4));
    }

    #[test]
    fn a_build_that_no_simulator_runs_is_refused_before_it_is_sent() {
        let call = Call::new("installApp", Duration::from_secs(5), Default::default());
        let refused = |path: &str| Build::open(path, &call).err().expect("a refusal");
        assert!(refused("App.app").message.contains("absolute"));
        assert!(refused("/nowhere/App.app").message.contains("no build"));
        let directory = std::env::temp_dir().join(format!("e2e-build-{}", uptime_ns()));
        let bundle = directory.join("Phone.app");
        std::fs::create_dir_all(&bundle).expect("a directory");
        let plist = "<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>com.example</string>\
            <key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array></dict></plist>";
        std::fs::write(bundle.join("Info.plist"), plist).expect("a plist");
        let failure = refused(&bundle.to_string_lossy());
        std::fs::remove_dir_all(&directory).expect("removed");
        assert_eq!(failure.code, DriverErrorCode::InvalidArgument);
        assert!(failure.message.contains("built for iPhoneOS"), "{}", failure.message);
    }

    #[test]
    fn a_link_in_a_container_is_removed_and_what_it_points_at_stays() {
        let root = std::env::temp_dir().join(format!("e2e-container-{}", uptime_ns()));
        let (container, outside) = (root.join("container"), root.join("outside"));
        std::fs::create_dir_all(&container).expect("a directory");
        std::fs::create_dir_all(&outside).expect("a directory");
        std::fs::write(outside.join("kept"), "").expect("a file");
        std::os::unix::fs::symlink(&outside, container.join("Library")).expect("a link");
        assert!(children(&container.join("Library")).expect("no children").is_empty());
        remove(&container.join("Library")).expect("removed");
        let kept = outside.join("kept").exists();
        std::fs::remove_dir_all(&root).expect("removed");
        assert!(kept);
    }
}
