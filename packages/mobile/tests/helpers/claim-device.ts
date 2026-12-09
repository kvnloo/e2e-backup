/**
 * One process racing for a device lock: waits until the shared start time,
 * claims, prints `claimed` or `refused`, and holds a won claim long enough
 * that every racer tries while its owner is live.
 */

import { claimDevice, lockToken } from '../../src/session-lock.ts';

const [device, start] = process.argv.slice(2) as [string, string];
while (Date.now() < Number(start)) {
  // Spin rather than sleep, so the racers leave together.
}
const claimed = claimDevice(device, lockToken());
process.stdout.write(claimed ? 'claimed\n' : 'refused\n');
if (claimed) setTimeout(() => process.exit(0), 3_000);
