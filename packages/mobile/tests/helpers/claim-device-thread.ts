/**
 * A `worker_threads` thread claiming a device: writes 1 (claimed) or 2
 * (refused) into the shared `outcome` it is handed. `claim-and-keep` leaves a
 * won claim held, as a thread that drives the device would; `stay` keeps the
 * thread running until it is terminated.
 */

import { workerData } from 'node:worker_threads';
import { claimDevice, lockToken, releaseDevice } from '../../src/session-lock.ts';

const { device, mode, stay, outcome } = workerData as { device: string; mode: string; stay: boolean; outcome: Int32Array };
const token = lockToken();
const claimed = claimDevice(device, token);
if (claimed && mode !== 'claim-and-keep') releaseDevice(device, token);
Atomics.store(outcome, 0, claimed ? 1 : 2);
Atomics.notify(outcome, 0);
if (stay) setInterval(() => {}, 60_000);
