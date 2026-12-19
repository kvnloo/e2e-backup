/**
 * The app's main process, reached over the Node inspector it opens with
 * `--inspect`: where `app.evaluate` runs, and where the main process's
 * console is read. An app that opens no inspector has none of this.
 */

import type { LogLocation } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import { Connection, webSocketTransport } from './cdp/connection.ts';
import { consoleText, locationOf } from './console-text.ts';
import { callForPlainData, checkJsonArgument, describeException, functionSource } from './evaluate.ts';
import type { ElectronMainModule } from './fixtures.ts';

/** One line the main process wrote to its console, and where in its code. */
export type MainConsole = (type: string, text: string, location: LogLocation | undefined) => void;

export class MainProcess {
  private module: Promise<string> | undefined;

  private constructor(private readonly connection: Connection) {}

  /** Connects to the inspector at `url` and starts reading the main process's console. */
  static async connect(url: string, timeoutMs: number, onConsole: MainConsole): Promise<MainProcess> {
    const connection = new Connection(await webSocketTransport(url, timeoutMs));
    const { root } = connection;
    root.on('Runtime.consoleAPICalled', (event) => {
      // Context 0 is the inspector's own; the app's console calls come from its default context.
      if (event.executionContextId !== 0) onConsole(event.type, consoleText(event.args), locationOf(event.stackTrace));
    });
    await root.send('Runtime.enable');
    return new MainProcess(connection);
  }

  /** The main process's `electron` module, held as a remote object for every call to receive. */
  private electronModule(): Promise<string> {
    if (this.module === undefined) {
      const module = (async () => {
        // `require` is in scope only with the command-line API, since Electron 28.
        const { result, exceptionDetails } = await this.connection.root.send('Runtime.evaluate', { expression: "require('electron')", includeCommandLineAPI: true });
        if (exceptionDetails !== undefined || result.objectId === undefined) throw new Error(`the main process has no electron module: ${exceptionDetails === undefined ? result.type : describeException(exceptionDetails)}`);
        return result.objectId;
      })();
      this.module = module;
      module.catch(() => {
        if (this.module === module) this.module = undefined;
      });
    }
    return this.module;
  }

  /**
   * Runs `fn` in the main process with its `electron` module and `arg`, and
   * returns what it returns as plain data (`plainData`). `fn` is sent as
   * source text, and `arg` as JSON.
   */
  async evaluate<R, A>(fn: (electron: ElectronMainModule, arg: A) => R | Promise<R>, arg: A): Promise<R> {
    checkJsonArgument(arg, 'app.evaluate');
    const source = functionSource(fn, 'app.evaluate');
    const objectId = await this.electronModule();
    return (await callForPlainData(this.connection.root, { objectId, source, leading: [{ objectId }], arg })) as R;
  }

  /**
   * Makes `globalThis[name]` a function the main process calls to tell the engine something at once, with no question
   * asked: `handler` gets each string passed to it, in order, even while the main process is then too busy to answer.
   */
  async bind(name: string, handler: (payload: string) => void): Promise<void> {
    const { root } = this.connection;
    root.on('Runtime.bindingCalled', (event) => {
      if (event.name === name) handler(event.payload);
    });
    await root.send('Runtime.addBinding', { name });
  }

  /** Disconnects. Node waits for its inspector's clients before it exits, so a quitting app is let go of here. */
  close(): void {
    this.connection.close();
  }

  /**
   * Disconnects once every answer the main process already sent has arrived, or after `withinMs`. Node says on stderr
   * that it waits for the client, and stderr can arrive before the inspector's last answers: an `app.evaluate` whose
   * function returned as the app quit would lose its result. Node answers in order, so one more answer comes after them.
   */
  async release(withinMs: number): Promise<void> {
    await answerWithin(this.connection.root.send('Runtime.getIsolateId'), withinMs);
    this.close();
  }
}
