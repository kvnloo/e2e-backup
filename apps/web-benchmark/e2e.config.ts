import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { github } from '@e2e-dev/github';
import { htmlReport } from '@e2e-dev/html-reporter';

const app = server({ executable: 'pnpm', args: ['run', 'start'], port: 4280, reuseExisting: true });

export default {
  projectId: 'dev.e2e.web-benchmark',
  tests: 'tests/**/*.e2e.ts',
  services: { app },
  targets: [
    {
      name: 'web',
      engine: web({ app: { url: 'http://127.0.0.1:4280' } }),
      needs: { app },
    },
  ],
  reporters: ['list', github({ key: 'web', artifact: htmlReport() })],
  credentials: {
    benchmark: {
      username: 'tester@tester.army',
      password: 'benchmark123',
    },
  },
} satisfies E2EConfig;
