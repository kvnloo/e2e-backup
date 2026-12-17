import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  projectId: 'dev.e2e.testbed-touch',
  tests: 'tests-touch/**/*.e2e.ts',
  services: {
    app: server({ executable: 'node', args: ['app/server.mjs'], env: { PORT: '4276' }, port: 4276 }),
  },
  targets: [
    {
      name: 'touch',
      engine: web({ touchscreen: true, app: { service: 'app' } }),
    },
  ],
} satisfies E2EConfig;
