use super::*;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Instant;

const LONG: Duration = Duration::from_secs(60);

/// What the fake devices saw, in order.
#[derive(Clone, Default)]
struct Journal(Arc<Mutex<Vec<String>>>);

impl Journal {
    fn add(&self, entry: impl Into<String>) {
        lock(&self.0).push(entry.into());
    }

    fn read(&self) -> Vec<String> {
        lock(&self.0).clone()
    }
}

struct Fake {
    backend: DeviceBackend,
    devices: Vec<&'static str>,
    journal: Journal,
}

fn device(id: &str, backend: DeviceBackend) -> DeviceInfo {
    let platform = if matches!(backend, DeviceBackend::Android | DeviceBackend::Apksim) { Platform::Android } else { Platform::Ios };
    DeviceInfo { id: id.into(), name: id.into(), platform, kind: DeviceKind::Simulator, backend, os_version: None, booted: true }
}

impl MobileBackend for Fake {
    fn list_devices(&self, _: &Call) -> Outcome<Vec<DeviceInfo>> {
        if self.devices.is_empty() {
            return Err(DriverFailure::engine(format!("{} found no tools", backend_name(self.backend))));
        }
        Ok(self.devices.iter().map(|id| device(id, self.backend)).collect())
    }

    fn boot(&self, device_id: &str, _: &Call) -> Outcome<DeviceInfo> {
        Ok(device(device_id, self.backend))
    }

    fn open(&self, config: &DeviceSessionConfig, _: &Claim, call: &Call) -> Outcome<OpenedSession> {
        if config.device_id == "slow" {
            // A backend that finishes opening although its caller left.
            let _ = call.wait(LONG);
        }
        let session = Box::new(FakeSession { journal: self.journal.clone() });
        Ok(OpenedSession { device: device(&config.device_id, self.backend), unit: CoordinateUnit::Pt, scale: 3.0, session })
    }

    fn doctor(&self, _: Option<&str>, _: &Call) -> Outcome<Vec<DoctorCheck>> {
        Ok(vec![DoctorCheck { name: backend_name(self.backend).into(), status: DoctorStatus::Warn, detail: String::new(), hint: None }])
    }
}

struct FakeSession {
    journal: Journal,
}

impl MobileSession for FakeSession {
    fn close(&mut self, _: &Call) -> Outcome<()> {
        self.journal.add("close");
        Ok(())
    }

    fn write_clipboard(&mut self, text: &str, _: &Call) -> Outcome<()> {
        self.journal.add(text);
        Ok(())
    }
}

impl Drop for FakeSession {
    fn drop(&mut self) {
        self.journal.add("drop");
    }
}

struct Rig {
    manager: Arc<SessionManager>,
    journal: Journal,
    claims: PathBuf,
}

impl Drop for Rig {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.claims);
    }
}

fn rig() -> Rig {
    static RIGS: AtomicU64 = AtomicU64::new(0);
    let claims = std::env::temp_dir().join(format!("e2e-mobile-core-{}-{}", std::process::id(), RIGS.fetch_add(1, Ordering::Relaxed)));
    let journal = Journal::default();
    let fake = |backend, devices: &[&'static str]| Box::new(Fake { backend, devices: devices.to_vec(), journal: journal.clone() });
    let backends = Backends {
        ios_sim: fake(DeviceBackend::IosSim, &["sim", "slow"]),
        ios_xctest: fake(DeviceBackend::IosXctest, &[]),
        android: fake(DeviceBackend::Android, &[]),
        apksim: fake(DeviceBackend::Apksim, &["apksim:demo"]),
    };
    Rig { manager: Arc::new(SessionManager::new(backends, claims.clone())), journal, claims }
}

fn config(device_id: &str) -> DeviceSessionConfig {
    DeviceSessionConfig {
        platform: Platform::Ios,
        device_id: device_id.into(),
        backend: None,
        coordinates: None,
        adb_host: None,
        adb_port: None,
        signing_team: None,
        bundle_prefix: None,
        allow_provisioning_updates: None,
        runner: None,
    }
}

impl Rig {
    fn ticket(&self, session: Option<&str>) -> Ticket {
        self.manager.begin("call", session, None, LONG).expect("a call with no id always begins")
    }

    fn open(&self, device_id: &str) -> Outcome<String> {
        self.manager.open_session(&config(device_id), &self.ticket(None)).map(|info| info.session_id)
    }

    /// Starts an operation that holds the session until its call ends or `Held::release`, and returns once it runs.
    fn hold(&self, session: &str) -> Held {
        let (running, started) = channel();
        let (release, released): (Sender<()>, Receiver<()>) = channel();
        let (manager, id) = (Arc::clone(&self.manager), session.to_owned());
        let thread = std::thread::spawn(move || {
            let ticket = manager.begin("snapshot", Some(&id), Some("held"), LONG)?;
            manager.run(&id, &ticket, |_, call| {
                running.send(()).expect("the test waits for it");
                while released.try_recv().is_err() {
                    call.wait(Duration::from_millis(1))?;
                }
                Ok(())
            })
        });
        started.recv().expect("the operation started");
        Held { release, thread }
    }
}

struct Held {
    release: Sender<()>,
    thread: std::thread::JoinHandle<Outcome<()>>,
}

impl Held {
    fn release(self) -> Outcome<()> {
        let _ = self.release.send(());
        self.thread.join().expect("the operation does not panic")
    }
}

fn code<T>(outcome: Outcome<T>) -> DriverErrorCode {
    outcome.err().expect("it fails").code
}

#[test]
fn operations_on_a_session_run_one_at_a_time() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let held = rig.hold(&id);
    let writer = {
        let (manager, id) = (Arc::clone(&rig.manager), id.clone());
        std::thread::spawn(move || {
            let ticket = manager.begin("writeClipboard", Some(&id), None, LONG)?;
            manager.run(&id, &ticket, |session, call| session.write_clipboard("second", call))
        })
    };
    let quick = rig.manager.begin("tap", Some(&id), None, Duration::from_millis(30)).unwrap();
    let failure = rig.manager.run(&id, &quick, |_, _| Ok(())).expect_err("the snapshot still runs");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::Timeout, false));
    assert_eq!(failure.message, "tap ran out of time waiting for snapshot to finish");
    assert_eq!(rig.journal.read(), Vec::<String>::new(), "the write waits for its turn");
    held.release().unwrap();
    writer.join().unwrap().unwrap();
    assert_eq!(rig.journal.read(), ["second"]);
}

#[test]
fn a_cancel_reaches_a_running_call_a_waiting_one_and_one_that_has_not_started() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let held = rig.hold(&id);
    let waiting = {
        let (manager, id) = (Arc::clone(&rig.manager), id.clone());
        let ticket = manager.begin("tap", Some(&id), Some("waiting"), LONG).unwrap();
        std::thread::spawn(move || manager.run(&id, &ticket, |_, _| Ok(())))
    };
    assert!(rig.manager.cancel(Some(&id), "waiting"));
    assert_eq!(code(waiting.join().unwrap()), DriverErrorCode::Cancelled);
    assert!(rig.manager.cancel(Some(&id), "held"));
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled);

    let early = rig.manager.begin("tap", Some(&id), Some("early"), LONG).unwrap();
    assert!(rig.manager.cancel(Some(&id), "early"));
    assert_eq!(code(rig.manager.run(&id, &early, |_, _| -> Outcome<()> { panic!("it must not run") })), DriverErrorCode::Cancelled);
    drop(early);
    assert!(!rig.manager.cancel(Some(&id), "early"), "a finished call is not live");
    assert_eq!(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(7)), Ok(7), "the session is still good");
}

#[test]
fn a_request_id_names_one_live_call_of_its_session() {
    let rig = rig();
    let first = rig.manager.begin("tap", Some("a"), Some("1"), LONG).unwrap();
    assert_eq!(code(rig.manager.begin("tap", Some("a"), Some("1"), LONG)), DriverErrorCode::InvalidArgument);
    let other = rig.manager.begin("tap", Some("b"), Some("1"), LONG).unwrap();
    assert!(rig.manager.cancel(Some("b"), "1"));
    assert!(other.call().token().is_cancelled() && !first.call().token().is_cancelled());
    drop(first);
    assert!(rig.manager.begin("tap", Some("a"), Some("1"), LONG).is_ok());
}

#[test]
fn two_adb_servers_can_each_have_a_device_of_one_name() {
    let rig = rig();
    let open = |host: Option<&str>, port| {
        let config = DeviceSessionConfig { platform: Platform::Android, adb_host: host.map(str::to_owned), adb_port: port, ..config("emulator-5554") };
        rig.manager.open_session(&config, &rig.ticket(None)).is_ok()
    };
    assert_eq!([open(None, None), open(Some("sandbox-1"), None), open(Some("sandbox-2"), None), open(None, Some(5038))], [true; 4]);
    assert!(!open(Some("127.0.0.1"), Some(5037)), "the usual server, by its name");
}

#[test]
fn a_device_has_one_session_until_that_one_closes() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let refused = rig.open("sim").expect_err("the device is taken");
    assert_eq!((refused.code, refused.retryable), (DriverErrorCode::EngineFailure, true));
    // Another process has a manager of its own, and shares only the directory of claims.
    let elsewhere = SessionManager::new(
        Backends { ios_sim: Box::new(Fake { backend: DeviceBackend::IosSim, devices: vec!["sim"], journal: Journal::default() }), ..Backends::default() },
        rig.claims.clone(),
    );
    let ticket = elsewhere.begin("openSession", None, None, LONG).unwrap();
    assert!(elsewhere.open_session(&config("sim"), &ticket).is_err());
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
    assert_eq!(rig.journal.read(), ["close", "drop"]);
    assert!(elsewhere.open_session(&config("sim"), &ticket).is_ok());
}

#[test]
fn closing_cancels_what_still_runs_and_ends_the_session() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let held = rig.hold(&id);
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled);
    assert_eq!(rig.journal.read(), ["close", "drop"]);
    assert_eq!(code(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(()))), DriverErrorCode::InvalidArgument);
    assert_ne!(rig.open("sim").unwrap(), id, "an id is never used twice");
}

#[test]
fn a_close_that_gives_up_waiting_still_frees_the_device() {
    // Its time runs out, or it is cancelled while it waits.
    for (timeout, code_then) in [(Duration::from_millis(20), DriverErrorCode::Timeout), (LONG, DriverErrorCode::Cancelled)] {
        let rig = rig();
        let id = rig.open("sim").unwrap();
        let (running, started) = channel();
        let (release, released) = channel::<()>();
        let stuck = {
            let (manager, id) = (Arc::clone(&rig.manager), id.clone());
            std::thread::spawn(move || {
                let ticket = manager.begin("snapshot", Some(&id), None, LONG)?;
                manager.run(&id, &ticket, |_, _| {
                    running.send(()).unwrap();
                    released.recv().unwrap();
                    Ok(())
                })
            })
        };
        started.recv().unwrap();
        let closing = {
            let (manager, id) = (Arc::clone(&rig.manager), id.clone());
            let ticket = manager.begin("closeSession", Some(&id), Some("close"), timeout).unwrap();
            let started = Instant::now();
            std::thread::spawn(move || (manager.close_session(&id, &ticket), started.elapsed()))
        };
        if code_then == DriverErrorCode::Cancelled {
            let waits = || lock(&rig.manager.closing).get(&id).is_some_and(|slot| lock(&slot.state).life == Life::Closing);
            while !waits() {
                std::thread::yield_now();
            }
            assert!(rig.manager.cancel(Some(&id), "close"));
        }
        let (closed, took) = closing.join().unwrap();
        assert_eq!(code(closed), code_then);
        assert!(took < LONG / 2, "it waited for its deadline");
        assert!(rig.open("sim").is_err(), "the operation still has the device");
        release.send(()).unwrap();
        stuck.join().unwrap().unwrap();
        assert_eq!(rig.journal.read(), ["drop"]);
        assert!(rig.open("sim").is_ok());
    }
}

#[test]
fn a_crash_ends_the_session_and_is_never_sent_again() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let failure = rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| -> Outcome<()> { panic!("index out of range") }).expect_err("it crashed");
    assert_eq!((failure.code, failure.delivered), (DriverErrorCode::EngineFailure, true));
    assert_eq!(failure.message, "call: the driver crashed: index out of range");
    assert_eq!(rig.journal.read(), ["drop"]);
    assert_eq!(code(rig.manager.run(&id, &rig.ticket(Some(&id)), |_, _| Ok(()))), DriverErrorCode::EngineFailure);
    rig.manager.close_session(&id, &rig.ticket(Some(&id))).unwrap();
    assert!(rig.open("sim").is_ok());
}

#[test]
fn an_open_whose_caller_left_leaves_no_session_behind() {
    let rig = rig();
    let ticket = rig.manager.begin("openSession", None, Some("open"), LONG).unwrap();
    let opening = {
        let manager = Arc::clone(&rig.manager);
        std::thread::spawn(move || manager.open_session(&config("slow"), &ticket))
    };
    assert!(rig.manager.cancel(None, "open"));
    assert_eq!(code(opening.join().unwrap()), DriverErrorCode::Cancelled);
    assert!(lock(&rig.manager.sessions).is_empty());
    // Taken again at once: the claim went with the session.
    let file = File::create(rig.claims.join("slow.lock"));
    assert!(file.is_err() || file.unwrap().try_lock().is_ok());
}

/// A ticket of a worker, which is one owner for all of its calls.
fn owned(rig: &Rig, session: Option<&str>, owner: &Owner) -> Ticket {
    rig.ticket(session).owned_by(owner)
}

#[test]
fn an_owner_that_ends_leaves_its_devices_free_and_the_others_alone() {
    let rig = rig();
    let (worker, main) = (Owner::default(), Owner::default());
    let open = |device: &str, owner| rig.manager.open_session(&config(device), &owned(&rig, None, owner)).unwrap().session_id;
    let (mine, other) = (open("sim", &worker), open("phone", &main));
    let held = rig.hold(&mine);
    rig.manager.retire(&worker);
    assert_eq!(code(held.thread.join().unwrap()), DriverErrorCode::Cancelled, "what it still ran is cancelled");
    assert_eq!(rig.journal.read(), ["drop"]);
    assert_eq!(code(rig.manager.run(&mine, &rig.ticket(Some(&mine)), |_, _| Ok(()))), DriverErrorCode::InvalidArgument);
    assert!(rig.open("sim").is_ok(), "the device is free again");
    assert_eq!(rig.manager.run(&other, &owned(&rig, Some(&other), &main), |_, _| Ok(7)), Ok(7));
}

#[test]
fn a_session_belongs_to_the_owner_that_used_it_last() {
    let rig = rig();
    let (worker, main) = (Owner::default(), Owner::default());
    let id = rig.manager.open_session(&config("sim"), &owned(&rig, None, &worker)).unwrap().session_id;
    rig.manager.run(&id, &owned(&rig, Some(&id), &main), |_, _| Ok(())).unwrap();
    rig.manager.retire(&worker);
    // A call the worker began before it ended comes late, and takes nothing back.
    rig.manager.run(&id, &owned(&rig, Some(&id), &worker), |_, _| Ok(())).unwrap();
    rig.manager.retire(&worker);
    assert_eq!(rig.journal.read(), Vec::<String>::new());
    rig.manager.retire(&main);
    assert_eq!(rig.journal.read(), ["drop"]);
}

#[test]
fn a_session_that_opens_after_its_owner_ended_is_ended_at_once() {
    let rig = rig();
    let worker = Owner::default();
    let ticket = owned(&rig, None, &worker);
    rig.manager.retire(&worker);
    assert_eq!(code(rig.manager.open_session(&config("sim"), &ticket)), DriverErrorCode::Cancelled);
    assert_eq!(rig.journal.read(), ["drop"]);
    assert!(rig.open("sim").is_ok());
}

#[test]
fn work_that_outlives_its_session_keeps_the_device() {
    let rig = rig();
    let claim = rig.manager.claim(&config("sim")).unwrap();
    let kept = claim.clone();
    drop(claim);
    assert!(rig.open("sim").expect_err("the stuck work can still reach the device").retryable);
    drop(kept);
    assert!(rig.open("sim").is_ok());
}

#[test]
fn an_ios_device_opens_on_the_backend_that_lists_it() {
    let rig = rig();
    let open = |config: DeviceSessionConfig| rig.manager.open_session(&config, &rig.ticket(None));
    assert_eq!(open(config("sim")).unwrap().backend, DeviceBackend::IosSim);
    assert_eq!(open(config("00008140-000A11223344801C")).unwrap().backend, DeviceBackend::IosXctest);
    let android = DeviceSessionConfig { platform: Platform::Android, ..config("emulator-5596") };
    assert_eq!(open(android).unwrap().backend, DeviceBackend::Android);
}

#[test]
fn an_ios_device_opens_on_a_machine_that_has_no_simulators() {
    let rig = rig();
    let phones = Fake { backend: DeviceBackend::IosXctest, devices: vec!["phone"], journal: rig.journal.clone() };
    let manager = SessionManager::new(Backends { ios_xctest: Box::new(phones), ..Backends::default() }, rig.claims.clone());
    assert_eq!(manager.open_session(&config("phone"), &rig.ticket(None)).unwrap().backend, DeviceBackend::IosXctest);
}

#[test]
fn a_config_that_cannot_work_is_refused_before_a_device_is_touched() {
    let rig = rig();
    let team = Some("ABCDE12345".to_owned());
    for bad in [
        config("  "),
        DeviceSessionConfig { coordinates: Some(AndroidCoordinates::Px), ..config("sim") },
        DeviceSessionConfig { adb_port: Some(5038), ..config("sim") },
        DeviceSessionConfig { backend: Some(DeviceBackend::Android), ..config("sim") },
        DeviceSessionConfig { backend: Some(DeviceBackend::IosSim), signing_team: team.clone(), ..config("sim") },
        DeviceSessionConfig { platform: Platform::Android, bundle_prefix: team, ..config("emulator-5596") },
        DeviceSessionConfig { platform: Platform::Android, backend: Some(DeviceBackend::Android), ..config("apksim:demo") },
        DeviceSessionConfig { platform: Platform::Android, backend: Some(DeviceBackend::Apksim), ..config("emulator-5596") },
        DeviceSessionConfig { platform: Platform::Android, adb_port: Some(5038), ..config("apksim:demo") },
    ] {
        assert_eq!(code(rig.manager.open_session(&bad, &rig.ticket(None))), DriverErrorCode::InvalidConfig, "{bad:?}");
    }
    assert!(!rig.claims.exists());
}

#[test]
fn a_backend_that_cannot_list_hides_no_devices_of_another() {
    let rig = rig();
    let list = rig.manager.list_devices(Platform::Ios, &rig.ticket(None)).unwrap();
    assert_eq!(list.devices.iter().map(|device| device.id.as_str()).collect::<Vec<_>>(), ["sim", "slow"]);
    assert_eq!(list.warnings, ["ios-xctest found no tools"]);
    let android = rig.manager.list_devices(Platform::Android, &rig.ticket(None)).unwrap();
    assert_eq!((android.devices[0].id.as_str(), &android.warnings[..]), ("apksim:demo", &["android found no tools".to_owned()][..]));
    // Nothing listed by one is no answer for the other.
    let fake = |backend| Box::new(Fake { backend, devices: Vec::new(), journal: Journal::default() });
    let broken =
        SessionManager::new(Backends { android: fake(DeviceBackend::Android), apksim: fake(DeviceBackend::Apksim), ..Backends::default() }, rig.claims.clone());
    assert_eq!(code(broken.list_devices(Platform::Android, &rig.ticket(None))), DriverErrorCode::EngineFailure);
}

#[test]
fn only_an_id_that_names_an_instance_reaches_apksim() {
    let rig = rig();
    let open = |device_id: &str| rig.manager.open_session(&DeviceSessionConfig { platform: Platform::Android, ..config(device_id) }, &rig.ticket(None));
    assert_eq!(open("apksim:demo").unwrap().backend, DeviceBackend::Apksim);
    assert_eq!(open("demo").unwrap().backend, DeviceBackend::Android);
    assert!(open("apksim:demo").expect_err("one session has the instance").retryable);
    let checked = |device_id| -> Vec<String> {
        rig.manager.doctor(Platform::Android, device_id, &rig.ticket(None)).unwrap().checks.into_iter().map(|check| check.name).collect()
    };
    assert_eq!([checked(Some("apksim:demo")), checked(Some("emulator-5554")), checked(None)], [vec!["apksim"], vec!["android"], vec!["android", "apksim"]]);
}

#[test]
fn an_operation_a_backend_leaves_out_is_unsupported() {
    let rig = rig();
    let id = rig.open("sim").unwrap();
    let ticket = rig.manager.begin("shake", Some(&id), None, LONG).unwrap();
    let failure = rig.manager.run(&id, &ticket, |session, call| session.shake(call)).expect_err("the fake has no shake");
    assert_eq!((failure.code, failure.message.as_str()), (DriverErrorCode::UnsupportedCapability, "this device does not support shake"));
}
