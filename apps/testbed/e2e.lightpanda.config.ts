import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { lightpanda } from '@e2e-dev/lightpanda';
import base, { TESTBED_APP } from './e2e.config.ts';

export default {
  ...base,
  targets: base.targets.map((target) => ({ ...target, name: 'lightpanda', engine: web({ browser: lightpanda({ loadResources: ['stylesheet', 'iframe'] }), app: TESTBED_APP }) })),
} satisfies E2EConfig;
