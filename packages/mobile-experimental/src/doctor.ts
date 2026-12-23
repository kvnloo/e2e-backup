import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EngineDoctorCheck } from '@e2e-dev/core/engine';
import type { MobileAppDeclaration } from './app.ts';
import type { MobileDriver } from './driver.ts';
import { answered, message, runCommand } from './errors.ts';
import type { MobileOptions } from './options.ts';
import { parsePlistDict } from './plist.ts';
import { findDevice, isDeviceList, listDevices } from './pool.ts';
import type { DeviceInfo, DoctorCheck } from './wire.ts';
import type { MobileRuntime } from './worker.ts';

const DOCTOR_MS = 120_000;

export interface DoctorInfo {
  readonly app: MobileAppDeclaration;
  readonly projectRoot: string;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
}

export async function mobileDoctor({ options, pool }: MobileRuntime, info: DoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  const { device } = options;
  if (device !== undefined && typeof device !== 'string' && !isDeviceList(device)) {
    return [{ id: 'device', status: 'skip', message: `devices and the build come from the "${device.name}" provider` }];
  }
  const { driver } = pool.access;
  const named = [device ?? []].flat();
  let listed: readonly DeviceInfo[] = [];
  const checks: EngineDoctorCheck[] = [];
  try {
    const list = await listDevices(driver, options.platform, info.signal);
    listed = list.devices;
    for (const warning of list.warnings) checks.push({ id: 'devices', status: 'warn', message: warning });
  } catch (cause) {
    if (info.signal.aborted) throw cause;
    checks.push({ id: 'devices', status: 'fail', message: message(cause) });
  }
  checks.push(...(await buildCheck(options, info, targetKind(named, listed))));
  if (named.length === 0) return [...checks, ...(await driverChecks(driver, options, undefined, info))];
  const reported = new Set<string>();
  for (const name of named) {
    for (const check of await driverChecks(driver, options, { name, id: findDevice(name, listed)?.id ?? name }, info)) {
      const key = JSON.stringify([check.id, check.message]);
      if (!reported.has(key)) checks.push(check);
      reported.add(key);
    }
  }
  return checks;
}

async function driverChecks(driver: MobileDriver, { platform }: MobileOptions, device: { readonly name: string; readonly id: string } | undefined, { signal, log }: DoctorInfo): Promise<readonly EngineDoctorCheck[]> {
  log(`checking the ${platform} driver${device === undefined ? '' : ` for "${device.name}"`}`);
  const { checks } = await runCommand('doctor', async () => answered(await driver.doctor(platform, device?.id ?? null, { signal, timeoutMs: DOCTOR_MS })), signal);
  return checks.map((check) => engineCheck(check, device?.name));
}

const DEVICE_CHECKS: ReadonlySet<string> = new Set(['device', 'lock', 'android-device']);

function engineCheck({ name, status, detail, hint }: DoctorCheck, device: string | undefined): EngineDoctorCheck {
  const id = name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-+|-+$/g, '');
  const text = status === 'pass' || hint === undefined ? detail : `${detail.replace(/[.\s]+$/, '')}. ${hint}`;
  return { id, status, message: device === undefined || !DEVICE_CHECKS.has(id) ? text : `"${device}": ${text}` };
}

type IosTargetKind = 'simulator' | 'device' | 'unknown';

function targetKind(named: readonly string[], listed: readonly DeviceInfo[]): IosTargetKind {
  const booted = listed.filter((device) => device.booted);
  const targets = named.length > 0 ? named.map((name) => findDevice(name, listed)) : booted;
  if (targets.length === 0) return 'simulator';
  if (targets.some((device) => device === undefined)) return 'unknown';
  const physical = targets.filter((device) => device?.kind === 'device').length;
  if (physical === targets.length) return 'device';
  return physical === 0 || named.length > 0 ? 'simulator' : 'unknown';
}

const SIMULATOR_SDK: Readonly<Record<string, string>> = {
  iPhoneOS: 'iphonesimulator',
  AppleTVOS: 'appletvsimulator',
  XROS: 'xrsimulator',
};

async function buildCheck(
  options: MobileOptions,
  info: DoctorInfo,
  kind: IosTargetKind,
): Promise<readonly EngineDoctorCheck[]> {
  const { appPath } = info.app;
  if (appPath === undefined) return [];
  const resolved = path.resolve(info.projectRoot, appPath);
  try {
    await stat(resolved);
  } catch {
    return [{ id: 'app-path', status: 'fail', message: `app.appPath ${resolved} does not exist; build the app or fix the path` }];
  }
  if (options.platform !== 'ios' || !resolved.toLowerCase().endsWith('.app')) {
    return [{ id: 'app-path', status: 'pass', message: resolved }];
  }

  let plistBytes: Buffer;
  try {
    plistBytes = await readFile(path.join(resolved, 'Info.plist'));
  } catch {
    return [{ id: 'app-path', status: 'pass', message: resolved }];
  }
  const plist = parsePlistDict(plistBytes);
  if (plist === undefined) return [{ id: 'app-path', status: 'pass', message: resolved }];

  const rawPlatforms = plist.CFBundleSupportedPlatforms;
  const platforms = Array.isArray(rawPlatforms) ? rawPlatforms.filter((entry): entry is string => typeof entry === 'string') : undefined;
  if (platforms !== undefined && !platforms.some((platform) => platform.endsWith('Simulator'))) {
    if (kind === 'simulator') {
      const sdk = platforms.map((platform) => SIMULATOR_SDK[platform]).find((entry) => entry !== undefined) ?? 'iphonesimulator';
      const detail = platforms.length > 0
        ? `is a device build (${platforms.join(', ')})`
        : 'is not a simulator build (CFBundleSupportedPlatforms names no simulator)';
      return [{
        id: 'app-path',
        status: 'fail',
        message: `app.appPath ${resolved} ${detail}; build for the simulator (-sdk ${sdk}) or point app.appPath at a Debug-${sdk} build`,
      }];
    }
  }

  const bundleId = typeof plist.CFBundleIdentifier === 'string' && plist.CFBundleIdentifier.length > 0
    ? plist.CFBundleIdentifier
    : undefined;
  const displayName = typeof plist.CFBundleDisplayName === 'string' && plist.CFBundleDisplayName.length > 0
    ? plist.CFBundleDisplayName
    : undefined;
  const bundleName = typeof plist.CFBundleName === 'string' && plist.CFBundleName.length > 0
    ? plist.CFBundleName
    : undefined;
  const targetBundleId = info.app.bundleId?.trim();
  if (targetBundleId !== undefined && targetBundleId.length > 0) {
    if (targetBundleId.includes('.')) {
      if (bundleId !== undefined && bundleId !== targetBundleId) {
        return [{
          id: 'app-path',
          status: 'fail',
          message: `app.appPath ${resolved} has CFBundleIdentifier ${bundleId}, but app.bundleId is ${targetBundleId}`,
        }];
      }
    } else {
      const appName = displayName ?? bundleName;
      if (appName !== undefined && appName.toLowerCase() !== targetBundleId.toLowerCase()) {
        const label = displayName !== undefined ? 'CFBundleDisplayName' : 'CFBundleName';
        return [{
          id: 'app-path',
          status: 'fail',
          message: `app.appPath ${resolved} has ${label} ${appName}, but app.bundleId is ${targetBundleId}`,
        }];
      }
    }
  }

  return [{ id: 'app-path', status: 'pass', message: resolved }];
}
