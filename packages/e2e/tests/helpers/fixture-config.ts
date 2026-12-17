import type { Engine } from '@e2e-dev/core/lib/engine/index';
import type { E2EConfig } from '../../src/index.ts';

export function engineConfig(engine: Engine, extra: Partial<E2EConfig> = {}): Partial<E2EConfig> {
  return { targets: [{ name: 'fake', engine }], ...extra };
}
