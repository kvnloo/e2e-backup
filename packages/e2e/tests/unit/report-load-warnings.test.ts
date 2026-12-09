import { describe, expect, it } from 'vitest';
import type { ReportMergeShard, ReportSystemLoad } from '../../src/report/build.ts';
import { systemLoadWarnings } from '../../src/report/load-warnings.ts';

function load(warning?: string): ReportSystemLoad {
  return { workers: 2, cpus: 4, samples: 3, saturatedPercent: 0, peakCpuPercent: 10, peakEventLoopDelayMs: 0, ...(warning === undefined ? {} : { warning }) };
}

function shard(index: number, systemLoad?: ReportSystemLoad): ReportMergeShard {
  return { index, id: `run-${index}`, status: 'passed', exitCode: 0, configDigest: '0'.repeat(64), ...(systemLoad === undefined ? {} : { systemLoad }) };
}

describe('systemLoadWarnings', () => {
  it("returns a single run's warning", () => {
    expect(systemLoadWarnings({ systemLoad: load('runner ran near capacity') })).toEqual(['runner ran near capacity']);
    expect(systemLoadWarnings({ systemLoad: load() })).toEqual([]);
    expect(systemLoadWarnings({})).toEqual([]);
  });

  it("prefixes each merged shard's warning with its index", () => {
    const shards = [shard(1, load('busy one')), shard(2, load()), shard(3), shard(4, load('busy four'))];
    expect(systemLoadWarnings({ merge: { shardDurationMs: 1, shards } })).toEqual(['shard 1: busy one', 'shard 4: busy four']);
  });
});
