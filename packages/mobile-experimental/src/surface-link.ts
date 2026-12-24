import { raceAbort, type EngineLaunchOptions } from '@e2e-dev/core/engine';
import type { DriverCall, OpenMobileDriver } from './driver.ts';
import { answered, runCommand } from './errors.ts';
import { boundedCall, invalidState, type Operation } from './support.ts';
import type { Envelope } from './wire.ts';

export type Run<T> = (driver: OpenMobileDriver, call: DriverCall) => Promise<Envelope<T>>;

type Phase = 'launch' | 'snapshot' | 'wait.transition' | 'wait.stability' | 'relocate' | 'input' | 'swipe';

export function tellHarness(call: () => void): void {
  try {
    call();
  } catch {
  }
}

export class DriverLink {
  driver: OpenMobileDriver | undefined;
  where: string | undefined;
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(private readonly timing: () => EngineLaunchOptions['onTiming']) {}

  requireDriver(): OpenMobileDriver {
    if (this.driver === undefined) throw invalidState('the mobile engine is not started');
    return this.driver;
  }

  get seesFrames(): boolean {
    const kind = this.driver?.session.device.kind;
    return kind === 'simulator' || kind === 'emulator';
  }

  async command<T>(label: string, run: Run<T>, operation: Operation): Promise<T> {
    const driver = this.requireDriver();
    return runCommand(label, () => this.track(run(driver, boundedCall(operation)).then(answered)), operation.signal, this.where);
  }

  input<T>(label: string, operation: Operation, work: (driver: OpenMobileDriver) => Promise<T>): Promise<T> {
    const driver = this.requireDriver();
    return runCommand(label, () => work(driver), operation.signal, this.where);
  }

  timed<T>(phase: Phase, pending: Promise<T>): Promise<T> {
    const report = this.timing();
    if (report === undefined) return pending;
    const start = Date.now();
    const finish = () => tellHarness(() => report(`mobile.${phase}`, Date.now() - start));
    void pending.then(finish, finish);
    return pending;
  }

  track<T>(pending: Promise<T>): Promise<T> {
    this.inflight.add(pending);
    const settled = (): void => {
      this.inflight.delete(pending);
    };
    pending.then(settled, settled);
    return pending;
  }

  async settleInflight(signal: AbortSignal): Promise<void> {
    while (this.inflight.size > 0) {
      await raceAbort(Promise.allSettled(this.inflight), signal, 'settling in-flight device commands');
    }
  }

  whenSettled(done: () => void): void {
    if (this.inflight.size === 0) {
      done();
      return;
    }
    void Promise.allSettled(this.inflight).then(() => this.whenSettled(done));
  }
}
