import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import shardWeights from './shard-weights.json' with { type: 'json' };

const DEFAULT_WEIGHT_SECONDS = 0.5;
const weights: Readonly<Record<string, number>> = shardWeights;

export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (shard === undefined) return files;
    const { index, count } = shard;
    const ranked = files
      .map((spec) => {
        const key = path.relative(this.ctx.config.root, spec.moduleId).replaceAll('\\', '/');
        return { spec, key, seconds: weights[key] ?? DEFAULT_WEIGHT_SECONDS };
      })
      .toSorted((a, b) => b.seconds - a.seconds || a.key.localeCompare(b.key));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const item of ranked) {
      let lightest = 0;
      for (let i = 1; i < count; i += 1) {
        if ((loads[i] ?? 0) < (loads[lightest] ?? 0)) lightest = i;
      }
      loads[lightest] = (loads[lightest] ?? 0) + item.seconds;
      if (lightest === index - 1) picked.push(item.spec);
    }
    return picked;
  }
}
