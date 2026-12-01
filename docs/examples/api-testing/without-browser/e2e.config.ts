import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

// Every target needs an engine. This one drives no UI, and its tests only call request.
const api = defineEngine({ name: 'api', version: '1.0.0', spiVersion: 1, platform: 'api' });

export default {
  targets: [{ engine: api }],
} satisfies E2EConfig;
