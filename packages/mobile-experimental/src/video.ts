import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { raceAbort, type VideoSegment } from '@e2e-dev/core/engine';
import type { DeviceAccess } from './connection.ts';
import { cancelled, driverFailure } from './errors.ts';
import type { MobileResource } from './bindings.ts';
import { recordLease, travelledLease, type DeviceLease, type RecordingDeviceProvider } from './provider.ts';
import { stopProviderRecording, type ProviderRecording } from './provider-recording.ts';
import { invalidState, type Operation } from './support.ts';
import type { VideoStopResult } from './wire.ts';

export interface ScreenRecorder {
  start(file: string, operation: Operation): Promise<unknown>;
  stop(operation: Operation): Promise<VideoStopResult>;
}

export interface LeaseRecorder {
  readonly provider: RecordingDeviceProvider;
  readonly lease: DeviceLease;
  readonly runId: string;
  readonly targetName: string;
}

export function leaseRecorder({ provider }: DeviceAccess, { binding, runId, targetName }: MobileResource): LeaseRecorder | undefined {
  const lease = travelledLease(binding);
  if (provider?.record === undefined || lease === undefined) return undefined;
  return { provider: provider as RecordingDeviceProvider, lease, runId, targetName };
}

interface ScreenRecording {
  readonly kind: 'screen';
  readonly file: string;
  startedAt: string;
  written?: string | undefined;
  stopping?: Promise<void> | undefined;
}

interface LeaseRecording {
  readonly kind: 'lease';
  readonly dir: string;
  readonly recorder: LeaseRecorder;
  readonly started: Promise<ProviderRecording>;
  stopping?: Promise<VideoSegment> | undefined;
  discarded?: boolean;
}

type Recording = ScreenRecording | LeaseRecording;

export class AttemptVideos {
  private directory: string | undefined;
  private readonly recordings: Recording[] = [];

  constructor(readonly attemptId: string) {}

  file(name: string): string {
    this.directory ??= mkdtempSync(path.join(tmpdir(), 'e2e-mobile-video-'));
    return path.join(this.directory, name);
  }

  add(recording: Recording): void {
    this.recordings.push(recording);
  }

  drop(recording: Recording): void {
    const at = this.recordings.indexOf(recording);
    if (at !== -1) this.recordings.splice(at, 1);
  }

  async discard(): Promise<void> {
    if (this.directory === undefined) return;
    await Promise.allSettled(this.recordings.flatMap(({ stopping }) => (stopping === undefined ? [] : [stopping])));
    for (const recording of this.recordings) if (recording.kind === 'lease') recording.discarded = true;
    removeDirectory(this.directory);
  }
}

function removeDirectory(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
  }
}

export class VideoRecorder {
  private recording: Recording | undefined;
  private lease: LeaseRecorder | undefined;

  constructor(private readonly screen: ScreenRecorder) {}

  attach(lease: LeaseRecorder | undefined): void {
    this.lease = lease;
  }

  async start(videos: AttemptVideos, operation: Operation): Promise<void> {
    if (operation.signal.aborted) throw cancelled('start video recording cancelled');
    if (this.recording !== undefined) throw invalidState('a video is already recording');
    if (this.lease !== undefined) return this.startLease(videos, this.lease, operation.signal);
    const recording: ScreenRecording = { kind: 'screen', file: videos.file(`video-${randomUUID().slice(0, 8)}.mp4`), startedAt: new Date().toISOString() };
    this.recording = recording;
    videos.add(recording);
    try {
      await this.screen.start(recording.file, operation);
      recording.startedAt = new Date().toISOString();
    } catch (cause) {
      if (driverFailure(cause)?.delivered === false && !operation.signal.aborted) {
        this.finished(recording);
        videos.drop(recording);
      }
      throw cause;
    }
  }

  async stop(operation: Operation): Promise<readonly VideoSegment[]> {
    const video = this.recording;
    if (video === undefined) return [];
    if (video.kind === 'lease') return [await this.stopLease(video, operation.signal)];
    await this.stopScreen(video, operation);
    if (video.written === undefined || !existsSync(video.written)) return [];
    return [{ data: await openAsBlob(video.written, { type: 'video/mp4' }), startedAt: video.startedAt }];
  }

  get active(): boolean {
    return this.recording !== undefined;
  }

  async settle(operation: Operation): Promise<boolean> {
    const video = this.recording;
    if (video?.kind === 'lease') await this.stopLease(video, operation.signal);
    if (video?.kind !== 'screen') return true;
    return this.stopScreen(video, operation).then(() => true, () => false);
  }

  async abandon(operation: Operation): Promise<void> {
    await this.settle(operation).catch(() => undefined);
  }

  forget(): void {
    this.recording = undefined;
  }

  private finished(recording: Recording): void {
    if (this.recording === recording) this.recording = undefined;
  }

  private stopScreen(video: ScreenRecording, { signal, timeoutMs }: Operation): Promise<void> {
    return raceAbort(() => {
      video.stopping ??= this.screen.stop({ signal: new AbortController().signal, timeoutMs }).then(
        (stopped) => {
          video.written = stopped.path;
          this.finished(video);
        },
        (cause: unknown) => {
          video.stopping = undefined;
          throw cause;
        },
      );
      return video.stopping;
    }, signal, 'stop video recording');
  }

  private async startLease(videos: AttemptVideos, recorder: LeaseRecorder, signal: AbortSignal): Promise<void> {
    const { provider, lease, runId, targetName } = recorder;
    const started = recordLease(provider, lease, { runId, targetName, attemptId: videos.attemptId, env: process.env, signal });
    const video: LeaseRecording = { kind: 'lease', recorder, started, dir: videos.file(randomUUID().slice(0, 8)) };
    this.recording = video;
    videos.add(video);
    void started.catch(() => this.finished(video));
    await raceAbort(started, signal, 'start video recording');
  }

  private stopLease(video: LeaseRecording, signal: AbortSignal): Promise<VideoSegment> {
    const { provider, lease } = video.recorder;
    video.stopping ??= (async () => {
      const recording = await video.started;
      try {
        return await stopProviderRecording({
          startedAt: recording.startedAt,
          stop: async (context) => {
            const result = await recording.stop(context);
            this.finished(video);
            return result;
          },
        }, { dir: video.dir, provider: `device provider "${provider.name}"`, leaseId: lease.id, signal });
      } finally {
        if (video.discarded === true) removeDirectory(path.dirname(video.dir));
      }
    })().finally(() => {
      video.stopping = undefined;
    });
    return raceAbort(video.stopping, signal, 'stop video recording');
  }
}
