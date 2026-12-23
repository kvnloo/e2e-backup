import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/engine';
import { message } from './errors.ts';

/** The XCTest runner built for iOS simulators, unpacked on this machine. */
export interface IosSimulatorRunner {
  /** Absolute path of the build products directory, which holds the `.xctestrun` file. */
  readonly productsDir: string;
  /** Absolute path of the runner app to install on the simulator. */
  readonly runnerAppPath: string;
  /** Bundle id the runner app installs as. */
  readonly bundleId: string;
  /** Version of what the engine and the runner say to each other. */
  readonly protocol: number;
}

const relativePath = z.string().min(1).refine((value) => !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'), 'must stay inside the runner directory');

const manifestSchema = z.object({
  protocol: z.number().int().positive(),
  simulator: z.object({
    productsDir: relativePath,
    runnerApp: relativePath,
    bundleId: z.string().min(1),
    files: z.record(relativePath, z.string().regex(/^[0-9a-f]{64}$/)).refine((files) => Object.keys(files).length > 0, 'must list the runner files'),
  }),
});

const RUNNER_PACKAGES = ['@e2e-dev/mobile-experimental-darwin-arm64', '@e2e-dev/mobile-experimental-darwin-x64'] as const;

function runnerDirectories(): string[] {
  const { resolve } = createRequire(import.meta.url);
  const packaged = RUNNER_PACKAGES.flatMap((name) => {
    try {
      return [path.join(path.dirname(resolve(`${name}/package.json`)), 'ios-runner')];
    } catch {
      return [];
    }
  });
  return [path.join(import.meta.dirname, '..', 'ios-runner'), ...packaged];
}

/**
 * Finds the packaged XCTest runner for iOS simulators and checks every file
 * of it against the digests in its manifest. A provider installs it on a
 * hosted simulator and leases the device with an `ios-xctest` transport.
 */
export async function resolveIosSimulatorRunner(directories: readonly string[] = runnerDirectories()): Promise<IosSimulatorRunner> {
  for (const directory of directories) {
    let manifest: string;
    try {
      manifest = await readFile(path.join(directory, 'manifest.json'), 'utf8');
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw unusable(directory, cause);
    }
    try {
      return await verified(directory, manifest);
    } catch (cause) {
      throw unusable(directory, cause);
    }
  }
  throw new ConfigurationError('TEST_SETUP_FAILED', `no iOS simulator runner is packaged with @e2e-dev/mobile-experimental; install ${RUNNER_PACKAGES[0]} beside it`);
}

function unusable(directory: string, cause: unknown): ConfigurationError {
  return new ConfigurationError('TEST_SETUP_FAILED', `the iOS simulator runner in ${directory} is unusable: ${message(cause)}; reinstall @e2e-dev/mobile-experimental`, { cause });
}

async function verified(directory: string, text: string): Promise<IosSimulatorRunner> {
  const { protocol, simulator } = manifestSchema.parse(JSON.parse(text));
  const root = await realpath(directory);
  const inside = async (file: string): Promise<string> => {
    const real = await realpath(path.join(root, file));
    if (!real.startsWith(`${root}${path.sep}`)) throw new Error(`${file} is outside the runner directory`);
    return real;
  };
  for (const [file, digest] of Object.entries(simulator.files)) {
    const actual = createHash('sha256').update(await readFile(await inside(file))).digest('hex');
    if (actual !== digest) throw new Error(`${file} does not match its digest`);
  }
  return {
    productsDir: await inside(simulator.productsDir),
    runnerAppPath: await inside(simulator.runnerApp),
    bundleId: simulator.bundleId,
    protocol,
  };
}
