import { server, type E2EConfig, type StepExecutor } from 'e2e';
import { web } from '@e2e-dev/web';

const scrollToRow: StepExecutor = {
  name: 'scroll-to-row',
  version: '1',
  cache: 'off',
  async runStep(context) {
    const row = /Row \d+/u.exec(context.step.instruction)?.[0];
    if (row === undefined) return { status: 'failed', summary: 'the step names no row', errorCode: 'STEP_NO_CONCLUSION' };
    await context.observe();
    await context.actions.scrollUntil(row, 'down');
    const screen = await context.observe();
    const line = screen.text.split('\n').find((entry) => entry.includes(`button "${row}"`));
    const id = /#(\S+)/u.exec(line ?? '')?.[1];
    if (id === undefined) return { status: 'failed', summary: `${row} is not on the screen`, errorCode: 'STEP_NO_CONCLUSION' };
    await context.actions.tap({ id });
    return { status: 'passed', summary: `tapped ${row}` };
  },
};

export default {
  projectId: 'dev.e2e.testbed-scroll',
  tests: 'tests-scroll/**/*.e2e.ts',
  services: {
    app: server({ executable: 'node', args: ['app/server.mjs'], env: { PORT: '4279' }, port: 4279 }),
  },
  targets: [
    {
      name: 'web',
      engine: web({ app: { service: 'app' } }),
    },
  ],
  agents: { default: { executor: scrollToRow } },
} satisfies E2EConfig;
