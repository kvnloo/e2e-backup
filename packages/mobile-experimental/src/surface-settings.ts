import { ConfigurationError, rejectUnknownKeys } from '@e2e-dev/core/engine';
import type { MobileOptions } from './options.ts';

export const DEFAULT_TRANSITION_MS = 500;

const DEFAULT_SETTLE_QUIET_MS = 150;

const MOBILE_OPTION_KEYS: readonly string[] = Object.keys({
  platform: true,
  app: true,
  device: true,
  session: true,
  snapshot: true,
  coordinates: true,
  settle: true,
  transition: true,
  videoTouches: true,
  signingTeam: true,
  bundlePrefix: true,
  allowProvisioningUpdates: true,
} satisfies Record<keyof MobileOptions, true>);

const SNAPSHOT_MODES: readonly string[] = Object.keys({ full: true, interactive: true } satisfies Record<NonNullable<MobileOptions['snapshot']>, true>);

const COORDINATE_UNITS: readonly string[] = Object.keys({ dp: true, px: true } satisfies Record<NonNullable<MobileOptions['coordinates']>, true>);

export interface SurfaceSettings {
  readonly settleQuietMs: number | undefined;
  readonly transitionMs: number;
  readonly interactiveSnapshots: boolean;
  readonly showTouches: boolean;
}

export function surfaceSettings(options: MobileOptions): SurfaceSettings {
  rejectUnknownKeys('mobile()', options, MOBILE_OPTION_KEYS);
  checkCoordinates(options);
  checkSigning(options);
  return {
    settleQuietMs: settleQuietMs(options.settle),
    transitionMs: transitionMs(options.transition),
    interactiveSnapshots: interactiveSnapshots(options.snapshot),
    showTouches: showTouches(options.videoTouches),
  };
}

function oneOf(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(' or ');
}

function transitionMs(transition: MobileOptions['transition']): number {
  const budget = transition ?? DEFAULT_TRANSITION_MS;
  if (!Number.isInteger(budget) || budget < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `transition` must be a non-negative integer of milliseconds');
  }
  return budget;
}

function settleQuietMs(settle: MobileOptions['settle']): number | undefined {
  if (settle === false) return undefined;
  const quietMs = settle ?? DEFAULT_SETTLE_QUIET_MS;
  if (!Number.isInteger(quietMs) || quietMs < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `settle` must be a non-negative integer of milliseconds, or false');
  }
  return quietMs;
}

function interactiveSnapshots(snapshot: MobileOptions['snapshot']): boolean {
  if (snapshot !== undefined && !SNAPSHOT_MODES.includes(snapshot)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`snapshot\` must be ${oneOf(SNAPSHOT_MODES)}, got ${JSON.stringify(snapshot)}`);
  }
  return snapshot === 'interactive';
}

function checkCoordinates({ coordinates, platform }: MobileOptions): void {
  if (coordinates === undefined) return;
  if (platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `coordinates` is Android only; iOS always uses points, so leave it out');
  }
  if (!COORDINATE_UNITS.includes(coordinates)) {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`coordinates\` must be ${oneOf(COORDINATE_UNITS)}, got ${JSON.stringify(coordinates)}`);
  }
}

function checkSigning(options: MobileOptions): void {
  for (const [name, type] of [['signingTeam', 'string'], ['bundlePrefix', 'string'], ['allowProvisioningUpdates', 'boolean']] as const) {
    const value = options[name];
    if (value === undefined) continue;
    if (options.platform !== 'ios') {
      throw new ConfigurationError('INVALID_CONFIG', `mobile: \`${name}\` is iOS only; Android runs the driver unsigned, so leave it out`);
    }
    if (typeof value !== type || value === '') {
      throw new ConfigurationError('INVALID_CONFIG', `mobile: \`${name}\` must be ${type === 'string' ? 'a non-empty string' : 'true or false'}, got ${JSON.stringify(value)}`);
    }
  }
}

function showTouches(videoTouches: MobileOptions['videoTouches']): boolean {
  if (videoTouches !== undefined && typeof videoTouches !== 'boolean') {
    throw new ConfigurationError('INVALID_CONFIG', `mobile: \`videoTouches\` must be true or false, got ${JSON.stringify(videoTouches)}`);
  }
  return videoTouches === true;
}
