import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const nothing = { dispose: async () => {} };
const empty = defineEngine({
  name: 'empty',
  version: '1.0.0',
  spiVersion: 2,
  platform: 'none',
  start: async () => ({ ...nothing, open: async () => nothing }),
});

export default {
  targets: [{ name: 'api', engine: empty }],
} satisfies E2EConfig;
