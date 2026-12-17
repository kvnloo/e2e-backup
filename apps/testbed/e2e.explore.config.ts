import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

const url = process.env.EXPLORE_APP_URL;
export default {
  projectId: 'dev.e2e.testbed-explore',
  tests: 'tests-explore/**/*.e2e.ts',
  services: { garden: server({ executable: 'node', args: ['app/bug-garden.mjs'], env: { PORT: '4275' }, port: 4275, autoStart: false }) },
  targets: [
    {
      name: 'web',
      engine: url === undefined ? web({ app: { service: 'garden' } }) : web({ app: { url } }),
    },
  ],
  timeout: 900_000,
  actionTimeout: 60_000,
  agents: {
    default: {
      model: gateway(process.env.E2E_MODEL ?? 'openai/gpt-6-luna-fast'),
      context: 'Bookshelf is a small online bookshop: a catalog, a cart, checkout, an account page, an orders page, and sign-in.',
    },
  },
  credentials: {
    ada: { username: 'ada@example.test', password: 'bookworm' },
  },
} satisfies E2EConfig;
