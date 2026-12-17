import { describe, expect, it } from 'vitest';
import type { Report1Document, ReportResult, ReportSystemLoad } from '../../src/report/build.ts';
import { foldLastRun } from '../../src/report/fold.ts';
import { mergeShardReports } from '../../src/report/merge.ts';
import type { ShardInput } from '../../src/report/merge-input.ts';
import { reportAttempt, reportDocument, reportResult, reportTarget } from '../helpers/report.ts';

function shard(index: number, systemLoad?: ReportSystemLoad): ShardInput {
  return {
    directory: `shard-${index}`,
    document: reportDocument({ id: `run-${index}`, shard: { index, total: 2 }, ...(systemLoad === undefined ? {} : { systemLoad }) }),
    shard: { index, total: 2 },
    carriedInterruptions: new Set(),
  };
}

describe('mergeShardReports', () => {
  it("keeps each shard's systemLoad on its merge entry and gives the merged run none of its own", () => {
    const load: ReportSystemLoad = {
      workers: 4,
      cpus: 2,
      samples: 9,
      saturatedPercent: 78,
      peakCpuPercent: 100,
      peakEventLoopDelayMs: 30,
      peakMemoryPercent: 64,
      warning: 'runner ran near capacity (CPU 100%; saturated 78% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding',
    };
    const { report } = mergeShardReports([shard(2), shard(1, load)]);
    expect(report.run.merge?.shards.map((entry) => [entry.index, entry.systemLoad])).toEqual([
      [1, load],
      [2, undefined],
    ]);
    expect(report.run.merge?.shards[1]).not.toHaveProperty('systemLoad');
    expect(report.run).not.toHaveProperty('systemLoad');
  });
});

describe('mergeShardReports after --last-failed', () => {
  const fingerprints = { web: 'a'.repeat(64), other: 'b'.repeat(64) };

  function row(testId: string, targetId: 'web' | 'other', status: 'passed' | 'failed'): ReportResult {
    return reportResult({
      id: `${testId}-${targetId}`,
      testId,
      targetId,
      status,
      attempts: [reportAttempt({ status })],
    });
  }

  function otherShard(testId: string, targetId: 'web' | 'other'): ReportResult {
    return reportResult({
      id: `${testId}-${targetId}`,
      testId,
      targetId,
      selected: false,
      status: 'skipped',
      skip: { cause: 'filtered', reason: 'outside the shard', otherShard: true },
      attempts: [],
    });
  }

  function shardInput(index: number, document: Report1Document): ShardInput {
    return { directory: `shard-${index}`, document, shard: { index, total: 2 }, carriedInterruptions: new Set() };
  }

  it('merges a shard whose rerun left out a target and never computed its app fingerprint', () => {
    const targets = [
      reportTarget({ id: 'web', appFingerprint: fingerprints.web }),
      reportTarget({ id: 'other', index: 1, appFingerprint: fingerprints.other }),
    ];
    const first = reportDocument({
      id: 'run-1',
      status: 'failed',
      exitCode: 1,
      shard: { index: 1, total: 2 },
      targets,
      results: [row('a', 'web', 'passed'), row('a', 'other', 'failed'), otherShard('b', 'web'), otherShard('b', 'other')],
    });
    const rerun = reportDocument({
      id: 'run-1-rerun',
      shard: { index: 1, total: 2 },
      targets: [reportTarget({ id: 'web' }), reportTarget({ id: 'other', index: 1, appFingerprint: fingerprints.other })],
      results: [
        reportResult({ id: 'a-web', testId: 'a', selected: false, status: 'skipped', skip: { cause: 'filtered', reason: 'passed last run' }, attempts: [] }),
        row('a', 'other', 'passed'),
        otherShard('b', 'web'),
        otherShard('b', 'other'),
      ],
    });
    const second = reportDocument({
      id: 'run-2',
      shard: { index: 2, total: 2 },
      targets,
      results: [otherShard('a', 'web'), otherShard('a', 'other'), row('b', 'web', 'passed'), row('b', 'other', 'passed')],
    });

    const folded = foldLastRun(rerun, first);
    expect(folded.run.targets.map((target) => target.appFingerprint)).toEqual([fingerprints.web, fingerprints.other]);
    expect(foldLastRun(rerun, folded).run.targets.map((target) => target.appFingerprint)).toEqual([fingerprints.web, fingerprints.other]);

    const { report } = mergeShardReports([shardInput(1, folded), shardInput(2, second)]);
    expect(report.run.targets.map((target) => target.appFingerprint)).toEqual([fingerprints.web, fingerprints.other]);
    expect(Object.fromEntries(report.run.results.map((result) => [result.id, result.status]))).toEqual({
      'a-web': 'passed',
      'a-other': 'flaky',
      'b-web': 'passed',
      'b-other': 'passed',
    });
  });
});
