import type { AlertAction, AppInstallParams, AppOpenParams, Appearance, BiometricParams, CoordinateUnit, DeviceInfo, DeviceList, DeviceSessionConfig, DoctorReport, DragParams, DriverErrorCode, DriverFailure, EnrollBiometricParams, Envelope, FillParams, FoldPose, ForegroundAppInfo, HardwareButton, ImageFormat, InstalledAppInfo, LocaleChange, LocationParams, LongPressParams, MultiTapParams, Orientation, PermissionParams, Platform, Point, PressKeyParams, RawSnapshot, RemoteKey, ScreenshotParams, SettleParams, SettleResult, SnapshotParams, SwipeParams, TapParams, TypeParams, VideoStartParams, VideoStopResult } from './wire.ts';

/** What every driver call carries: when to give up, and the signal that stops it. */
export interface DriverCall {
  /** The call answers `TIMEOUT` after this long. */
  readonly timeoutMs: number;
  /** Stops the call: it sends no input from then on, though what it sent stays sent. */
  readonly signal: AbortSignal;
}

/** A picture of the screen. */
export interface ScreenshotImage {
  /** The encoded file. */
  readonly data: Buffer;
  /** Pixels, as `height` is. */
  readonly width: number;
  readonly height: number;
  /** Pixels per unit of the session. */
  readonly scale: number;
  readonly format: ImageFormat;
}

/**
 * Every operation on an open device. A call never rejects: it answers
 * `{ ok: true, value }`, or `{ ok: false, error }`, where `error.delivered`
 * says that input may have reached the device. The engine never sends such a
 * call again.
 */
export interface MobileDriverOperations {
  /** Opens an app, or a link in one, and answers what is in front then. */
  openApp(params: AppOpenParams, call: DriverCall): Promise<Envelope<ForegroundAppInfo>>;
  /** Ends the app if it runs. */
  closeApp(bundleId: string, call: DriverCall): Promise<Envelope<null>>;
  /** Installs a build, over the one that is there unless `reinstall` is set. */
  installApp(params: AppInstallParams, call: DriverCall): Promise<Envelope<InstalledAppInfo>>;
  /** Removes an app and its data. False when it was not installed. */
  uninstallApp(bundleId: string, call: DriverCall): Promise<Envelope<boolean>>;
  /** The installed apps. */
  listApps(call: DriverCall): Promise<Envelope<InstalledAppInfo[]>>;
  /** Clears the app's data, and leaves it installed and closed. */
  clearAppData(bundleId: string, call: DriverCall): Promise<Envelope<null>>;
  /** The app in front; `null` on the home screen, except on Android while an app the session opened is not closed: then it is the launcher. */
  foregroundApp(call: DriverCall): Promise<Envelope<ForegroundAppInfo | null>>;
  /** Reads the accessibility tree. */
  snapshot(params: SnapshotParams, call: DriverCall): Promise<Envelope<RawSnapshot>>;
  /** Captures the screen. */
  screenshot(params: ScreenshotParams, call: DriverCall): Promise<Envelope<ScreenshotImage>>;
  /** Waits for the screen to hold still. */
  settle(params: SettleParams, call: DriverCall): Promise<Envelope<SettleResult>>;
  /** Taps once. */
  tap(params: TapParams, call: DriverCall): Promise<Envelope<null>>;
  /** Taps several times in a row on one spot. */
  multiTap(params: MultiTapParams, call: DriverCall): Promise<Envelope<null>>;
  /** Presses and holds. */
  longPress(params: LongPressParams, call: DriverCall): Promise<Envelope<null>>;
  /** Moves the pointer over a point without a press. */
  hover(point: Point, call: DriverCall): Promise<Envelope<null>>;
  /** Moves a finger from one point to another. */
  swipe(params: SwipeParams, call: DriverCall): Promise<Envelope<null>>;
  /** Picks an element up, carries it, and drops it. */
  drag(params: DragParams, call: DriverCall): Promise<Envelope<null>>;
  /** Replaces what a field holds. */
  fill(params: FillParams, call: DriverCall): Promise<Envelope<null>>;
  /** Types into whatever has the focus. */
  typeText(params: TypeParams, call: DriverCall): Promise<Envelope<null>>;
  /** Presses a key that has a name of its own. */
  pressKey(params: PressKeyParams, call: DriverCall): Promise<Envelope<null>>;
  /** Hides the software keyboard. */
  dismissKeyboard(call: DriverCall): Promise<Envelope<null>>;
  /** Goes back one screen. */
  back(call: DriverCall): Promise<Envelope<null>>;
  /** Goes to the home screen. */
  home(call: DriverCall): Promise<Envelope<null>>;
  /** Presses a button on the side of the device. */
  pressButton(button: HardwareButton, call: DriverCall): Promise<Envelope<null>>;
  /** Presses a button of a TV remote. */
  pressRemote(key: RemoteKey, call: DriverCall): Promise<Envelope<null>>;
  /** Answers the system alert that is up. */
  alert(action: AlertAction, call: DriverCall): Promise<Envelope<null>>;
  /** Shakes the device. */
  shake(call: DriverCall): Promise<Envelope<null>>;
  /** Locks the screen. */
  lock(call: DriverCall): Promise<Envelope<null>>;
  /** Unlocks the screen. */
  unlock(call: DriverCall): Promise<Envelope<null>>;
  /** Whether the screen is locked. */
  isLocked(call: DriverCall): Promise<Envelope<boolean>>;
  /** Grants, denies, or resets a permission of an app. */
  setPermission(params: PermissionParams, call: DriverCall): Promise<Envelope<null>>;
  /** Puts the device at a place. */
  setLocation(params: LocationParams, call: DriverCall): Promise<Envelope<null>>;
  /** Ends what `setLocation` set. */
  clearLocation(call: DriverCall): Promise<Envelope<null>>;
  /** Turns dark mode on or off. */
  setAppearance(appearance: Appearance, call: DriverCall): Promise<Envelope<null>>;
  /** Sets the language and region from a BCP 47 tag, or removes the setting with `null`, and answers what it replaced. */
  setLocale(locale: string | null, call: DriverCall): Promise<Envelope<LocaleChange>>;
  /** Turns the interface. */
  setOrientation(orientation: Orientation, call: DriverCall): Promise<Envelope<null>>;
  /** Turns Wi-Fi on or off. */
  setWifi(enabled: boolean, call: DriverCall): Promise<Envelope<null>>;
  /** Turns airplane mode on or off. */
  setAirplaneMode(enabled: boolean, call: DriverCall): Promise<Envelope<null>>;
  /** Folds or unfolds the device. */
  fold(pose: FoldPose, call: DriverCall): Promise<Envelope<null>>;
  /** Answers the biometric prompt that is up. */
  biometric(params: BiometricParams, call: DriverCall): Promise<Envelope<null>>;
  /** Enrolls a face or a finger, or removes it. */
  enrollBiometric(params: EnrollBiometricParams, call: DriverCall): Promise<Envelope<null>>;
  /** Empties the keychain. */
  clearKeychain(call: DriverCall): Promise<Envelope<null>>;
  /** The text on the clipboard; empty when it holds none. */
  readClipboard(call: DriverCall): Promise<Envelope<string>>;
  /** Puts text on the clipboard. */
  writeClipboard(text: string, call: DriverCall): Promise<Envelope<null>>;
  /** Starts recording the screen, and resolves once frames are written. */
  startVideo(params: VideoStartParams, call: DriverCall): Promise<Envelope<null>>;
  /** Ends the recording, and resolves once its file is complete. */
  stopVideo(call: DriverCall): Promise<Envelope<VideoStopResult>>;
}

export type DriverOperation = keyof MobileDriverOperations;

export const OPERATIONS = Object.keys({
  openApp: true,
  closeApp: true,
  installApp: true,
  uninstallApp: true,
  listApps: true,
  clearAppData: true,
  foregroundApp: true,
  snapshot: true,
  screenshot: true,
  settle: true,
  tap: true,
  multiTap: true,
  longPress: true,
  hover: true,
  swipe: true,
  drag: true,
  fill: true,
  typeText: true,
  pressKey: true,
  dismissKeyboard: true,
  back: true,
  home: true,
  pressButton: true,
  pressRemote: true,
  alert: true,
  shake: true,
  lock: true,
  unlock: true,
  isLocked: true,
  setPermission: true,
  setLocation: true,
  clearLocation: true,
  setAppearance: true,
  setLocale: true,
  setOrientation: true,
  setWifi: true,
  setAirplaneMode: true,
  fold: true,
  biometric: true,
  enrollBiometric: true,
  clearKeychain: true,
  readClipboard: true,
  writeClipboard: true,
  startVideo: true,
  stopVideo: true,
} satisfies Record<DriverOperation, true>) as readonly DriverOperation[];

/** The device an adapter drives, and the unit it measures in. */
export interface DriverSessionInfo {
  readonly sessionId: string;
  /** What points and frames are measured in. */
  readonly unit: CoordinateUnit;
  /** Pixels per unit. */
  readonly scale: number;
  readonly device: Omit<DeviceInfo, 'backend'>;
}

/**
 * One open device. The native driver, the WebDriver driver, and a provider's
 * own `connect()` all answer with one. An operation it leaves out is refused
 * as `UNSUPPORTED_CAPABILITY`. `close` ends this connection alone: the device
 * and its app stay as they are.
 */
export interface MobileDriverAdapter extends Partial<Omit<MobileDriverOperations, 'snapshot'>>, Pick<MobileDriverOperations, 'snapshot'> {
  readonly session: DriverSessionInfo;
  close(call: DriverCall): Promise<Envelope<null>>;
}

/** An open device with every operation: one its adapter leaves out answers `UNSUPPORTED_CAPABILITY`. */
export type OpenMobileDriver = MobileDriverOperations & Pick<MobileDriverAdapter, 'session' | 'close'>;

export interface MobileDriver {
  listDevices(platform: Platform, call: DriverCall): Promise<Envelope<DeviceList>>;
  bootDevice(platform: Platform, deviceId: string, call: DriverCall): Promise<Envelope<DeviceInfo>>;
  doctor(platform: Platform, deviceId: string | null, call: DriverCall): Promise<Envelope<DoctorReport>>;
  openSession(config: DeviceSessionConfig, call: DriverCall): Promise<Envelope<MobileDriverAdapter>>;
}

export function refused(code: DriverErrorCode, message: string): { readonly ok: false; readonly error: DriverFailure } {
  return { ok: false, error: { code, message, delivered: false, retryable: false } };
}

export function isDriverAdapter(value: unknown): value is MobileDriverAdapter {
  if (typeof value !== 'object' || value === null) return false;
  const { session, snapshot, close } = value as Partial<Record<keyof MobileDriverAdapter, unknown>>;
  return typeof session === 'object' && session !== null && typeof snapshot === 'function' && typeof close === 'function';
}

export function withEveryOperation(adapter: MobileDriverAdapter): OpenMobileDriver {
  const operations: Partial<Record<DriverOperation, unknown>> = Object.fromEntries(OPERATIONS.map((name) => {
    const operation = adapter[name] as ((...args: unknown[]) => unknown) | undefined;
    return [name, operation?.bind(adapter) ?? (async () => refused('UNSUPPORTED_CAPABILITY', `this device does not support ${name}`))];
  }));
  return { ...(operations as MobileDriverOperations), session: adapter.session, close: (call) => adapter.close(call) };
}
