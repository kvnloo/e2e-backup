import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { lightpanda } from '@e2e-dev/lightpanda';
import agentConfig from './e2e.agent.config.ts';

export default {
  ...agentConfig,
  projectId: 'dev.e2e.testbed-agent-lightpanda',
  services: { app: server({ executable: 'node', args: ['app/server.mjs'], env: { PORT: '4273' }, port: 4273 }) },
  targets: agentConfig.targets.map((target) => ({
    ...target,
    name: 'lightpanda',
    engine: web({ browser: lightpanda({ loadResources: ['stylesheet', 'iframe'] }), app: { service: 'app' } }),
  })),
} satisfies E2EConfig;
