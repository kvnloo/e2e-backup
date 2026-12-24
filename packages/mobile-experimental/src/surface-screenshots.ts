import { ConfigurationError, EngineError, type EngineScreenshotOptions, type ObservationPixels } from '@e2e-dev/core/engine';
import { cancelled, isDensityUnknown, runCommand } from './errors.ts';
import type { MobileOptions } from './options.ts';
import { maskPng, type PointScale } from './png.ts';
import { secureBounds, type Screen } from './screen.ts';
import { measuresInDp, unsupported, type InputBudget, type Operation } from './support.ts';
import type { DriverLink } from './surface-link.ts';
import type { Rect } from './wire.ts';

type MaskedShot = { readonly data: Uint8Array; readonly problem?: undefined } | { readonly problem: 'density-changed' | 'size-mismatch' | 'unreadable' };

export interface ScreenPixels {
  readonly pixels?: ObservationPixels;
  readonly masked: number;
}

function withheld(reason: string): EngineError {
  return new EngineError('ENGINE_FAILURE', `${reason}; screenshot withheld`, { retryable: false });
}

export function rejectPartialScreenshot(options: EngineScreenshotOptions): void {
  if (options.fullPage === true) throw unsupported('a device screenshot captures the screen; there is no page beyond it to capture');
  if (options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen; it takes no clip');
}

export class SurfaceScreenshots {
  private readonly isAndroid: boolean;
  private readonly inDp: boolean;

  constructor(
    options: MobileOptions,
    private readonly link: DriverLink,
  ) {
    this.isAndroid = options.platform === 'android';
    this.inDp = measuresInDp(options);
  }

  async image(screen: Screen, operation: Operation, budget: InputBudget): Promise<Blob> {
    const secure = secureBounds(screen);
    if (secure === undefined) {
      throw new ConfigurationError('POLICY_DENIED', 'a secure field on screen has no bounds to mask, so the screenshot is withheld');
    }
    const shot = await this.capture(screen, secure, false, operation, budget);
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    switch (shot.problem) {
      case undefined:
        return new Blob([shot.data.slice()], { type: 'image/png' });
      case 'density-changed':
        throw withheld('the display density changed between the screen capture and the screenshot, so the secure fields on it can\'t be placed to mask them');
      case 'unreadable':
        throw withheld('the screenshot could not be read to mask the secure fields on screen');
      case 'size-mismatch': {
        const remedy = this.inDp ? '. If the app window sits beside a side navigation bar, mobile({ platform: \'android\', coordinates: \'px\' }) masks it' : '';
        throw new EngineError('ENGINE_FAILURE', `the screenshot's size doesn't match the screen, so the secure fields on it can't be placed to mask them; screenshot withheld${remedy}`, { retryable: false });
      }
    }
  }

  async pixels(screen: Screen, comparable: boolean, operation: Operation, budget: InputBudget): Promise<ScreenPixels | undefined> {
    const secure = secureBounds(screen);
    if (secure === undefined) return { masked: 0 };
    let shot: MaskedShot;
    try {
      shot = await this.capture(screen, secure, comparable, operation, budget);
    } catch (cause) {
      if ((cause instanceof EngineError && cause.code === 'OPERATION_TIMEOUT') || isDensityUnknown(cause)) throw cause;
      return undefined;
    }
    if (operation.signal.aborted) throw cancelled('screenshot cancelled');
    if (shot.problem === 'unreadable') return undefined;
    if (shot.problem !== undefined) return { masked: 0 };
    const scale = this.isAndroid ? { scale: this.inDp ? screen.capture.raw.scale : 1 } : {};
    return { pixels: { data: shot.data, mediaType: 'image/png', ...scale }, masked: secure.length };
  }

  private async capture(screen: Screen, secure: readonly Rect[], normalizeStatusBar: boolean, operation: Operation, budget: InputBudget): Promise<MaskedShot> {
    const { raw } = screen.capture;
    const shot = await runCommand('screenshot', () => budget.read((call) => this.link.requireDriver().screenshot({ format: 'png', normalizeStatusBar }, call)), operation.signal, this.link.where);
    const data = new Uint8Array(shot.data);
    if (secure.length === 0) return { data };
    if (this.isAndroid && shot.scale !== raw.scale) return { problem: 'density-changed' };
    try {
      const masked = await maskPng(data, secure, this.maskScale(screen));
      return masked === 'size-mismatch' ? { problem: masked } : { data: masked };
    } catch {
      return { problem: 'unreadable' };
    }
  }

  private maskScale({ viewport, capture: { raw } }: Screen): PointScale {
    if (!this.isAndroid) return { pointWidth: viewport.width, pointHeight: viewport.height };
    return this.inDp ? { density: raw.scale, screen: viewport } : { physical: viewport };
  }
}
