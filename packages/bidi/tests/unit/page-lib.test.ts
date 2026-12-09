import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';
import { focusedFrame, installPreloadScripts, LIBRARY_CALL, pageCall, pageCallInRealm, pageRead, type ReadOptions } from '../../src/page-lib.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** What one page library command sent: the function declaration and its arguments. */
interface Sent {
  readonly declaration: string;
  readonly args: readonly { readonly type: string; readonly value: string }[];
}

/** Captures the command the page library sends, and answers with nothing. */
async function sent(call: (connection: BidiConnection) => Promise<unknown>): Promise<Sent> {
  let command: Sent = { declaration: '', args: [] };
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const parsed = JSON.parse(message) as { id: number; params: { functionDeclaration: string; arguments: Sent['args'] } };
      command = { declaration: parsed.params.functionDeclaration, args: parsed.params.arguments };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { type: 'success', realm: 'r', result: { type: 'undefined' } } })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  await call(new BidiConnection(transport)).catch(() => undefined);
  return command;
}

describe('page library', () => {
  // The library is sent as source text: plain JavaScript a type checker never sees, so a TypeScript cast there fails only in the page.
  it('sends source the page can parse, for a call and a read', async () => {
    const options: ReadOptions = { testIdAttribute: 'data-testid', secureFieldSelector: SECURE_FIELD_SELECTOR, mode: { kind: 'all', maxNodes: 10, idSeed: 1 } };
    const call = await sent((connection) => pageCall(connection, 'context', 'readyState'));
    const read = await sent((connection) => pageRead(connection, 'context', options, ['#a']));
    for (const { declaration } of [call, read]) {
      // A command that left the declaration out sends undefined, which parses as source too.
      expect(typeof declaration).toBe('string');
      expect(declaration.length).toBeGreaterThan(0);
      expect(() => new Function(`return (${declaration});`)).not.toThrow();
    }
    expect(read.args.map((arg) => arg.value)).toEqual(['read', JSON.stringify([options, ['#a'], false, false])]);
  });

  // A page may replace a built-in the library names (`window.Map = 1`); the library reads the copy the preload script took before the page's scripts ran.
  it('runs with the built-ins the preload script kept when the page replaces them', async () => {
    const preloads: string[] = [];
    let receive: (message: string) => void = () => undefined;
    const transport: BidiTransport = {
      send: (message) => {
        const parsed = JSON.parse(message) as { id: number; params: { functionDeclaration: string } };
        preloads.push(parsed.params.functionDeclaration);
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id: parsed.id, result: { script: 'preload' } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    await installPreloadScripts(new BidiConnection(transport), 'user-context');
    const { declaration } = await sent((connection) => pageCall(connection, 'context', 'readyState'));
    // The closed-shadow preload wraps `Element.prototype.attachShadow`.
    const page = vm.createContext({ document: { readyState: 'complete' }, Element: { prototype: {} } });
    for (const preload of preloads) vm.runInContext(`(${preload})()`, page);
    vm.runInContext('globalThis.JSON = null; globalThis.Map = 1; globalThis.Event = null; globalThis.Symbol = undefined;', page);
    const call = vm.runInContext(`(${declaration})`, page) as (name: string, json: string) => Promise<unknown>;
    await expect(call('readyState', '[]')).resolves.toBe('"complete"');
    // Without the preload's copy, the page's replacements are what the library reads.
    const bare = vm.createContext({ document: { readyState: 'complete' } });
    vm.runInContext('globalThis.JSON = null;', bare);
    await expect((vm.runInContext(`(${declaration})`, bare) as (name: string, json: string) => Promise<unknown>)('readyState', '[]')).rejects.toThrow();
  });

  // A window answers as its browsing context only when the call returns it as it is: as JSON it is `{}`.
  it('answers the focused iframe as its window, not as JSON', async () => {
    const { declaration } = await sent((connection) => focusedFrame(connection, 'context'));
    const frameWindow = { name: 'frame window' };
    /** Stands in for `Document` and `ShadowRoot`, which the library tests a root against. */
    class Root {
      activeElement = { localName: 'iframe', contentWindow: frameWindow, shadowRoot: null };
    }
    const document = new Root();
    const page = vm.createContext({ document, Document: Root, ShadowRoot: Root });
    const call = vm.runInContext(`(${declaration})`, page) as (name: string, json: string) => Promise<unknown>;
    await expect(call('focusedFrame', '[]')).resolves.toBe(frameWindow);
    document.activeElement = { localName: 'input', contentWindow: frameWindow, shadowRoot: null };
    await expect(call('focusedFrame', '[]')).resolves.toBeNull();
  });
});

/** One `script.callFunction` the library sent: its declaration, `this`, arguments, and target. */
interface LibraryCommand {
  readonly declaration: string;
  readonly handle: string | undefined;
  readonly args: readonly string[];
  readonly context: string;
}

/**
 * A browser whose documents each keep the library a call installs there:
 * `navigate` replaces a context's document, after which the handle made for
 * the old one answers `no such handle`, as Chromium and Firefox do. `install`
 * answers each install; by default a handle to the context's current document.
 */
function browserWithDocuments(install?: (context: string) => unknown): {
  connection: BidiConnection;
  commands: LibraryCommand[];
  navigate(context: string): void;
  destroy(context: string): void;
} {
  const commands: LibraryCommand[] = [];
  const documents = new Map<string, number>();
  let receive: (message: string) => void = () => undefined;
  const reply = (message: object): void => queueMicrotask(() => receive(JSON.stringify(message)));
  const transport: BidiTransport = {
    send: (message) => {
      const { id, params } = JSON.parse(message) as { id: number; params: { functionDeclaration: string; this?: { handle: string }; target: { context: string }; arguments?: { value: string }[] } };
      const { context } = params.target;
      const document = `${context}#${documents.get(context) ?? 0}`;
      commands.push({ declaration: params.functionDeclaration, handle: params.this?.handle, args: (params.arguments ?? []).map((arg) => arg.value), context });
      if (params.arguments === undefined) {
        const result = install === undefined ? { type: 'object', handle: `library@${document}` } : install(context);
        return reply({ type: 'success', id, result: { type: 'success', realm: document, result } });
      }
      if (params.this !== undefined && params.this.handle !== `library@${document}`) return reply({ type: 'error', id, error: 'no such handle', message: 'Handle was not found.' });
      reply({ type: 'success', id, result: { type: 'success', realm: document, result: { type: 'string', value: JSON.stringify(document) } } });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return {
    connection: new BidiConnection(transport),
    commands,
    navigate: (context) => documents.set(context, (documents.get(context) ?? 0) + 1),
    destroy: (context) => receive(JSON.stringify({ type: 'event', method: 'browsingContext.contextDestroyed', params: { context, children: [], url: 'about:blank', userContext: 'default', clientWindow: 'w', originalOpener: null, parent: null } })),
  };
}

describe('the library kept in each document', () => {
  it('sends the library once per document and calls it by its handle after that', async () => {
    const { connection, commands } = browserWithDocuments();
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await expect(pageCall(connection, 'frame', 'readyState')).resolves.toBe('frame#0');
    const installs = commands.filter((command) => command.args.length === 0);
    expect(installs.map((command) => command.context)).toEqual(['top', 'frame']);
    const calls = commands.filter((command) => command.args.length > 0);
    expect(calls.map((command) => command.handle)).toEqual(['library@top#0', 'library@top#0', 'library@frame#0']);
    // The library's source goes out with the installs only.
    for (const call of calls) expect(call.declaration.length).toBeLessThan(200);
    expect(installs[0]!.declaration.length).toBeGreaterThan(10_000);
  });

  it('installs again in the document a navigation put in place of the one it kept, and answers from it', async () => {
    const { connection, commands, navigate } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    navigate('top');
    await expect(pageCallInRealm(connection, 'top', 'readyState')).resolves.toEqual({ value: 'top#1', realm: 'top#1' });
    expect(commands.map((command) => command.handle ?? (command.args.length === 0 ? 'install' : 'whole'))).toEqual(['install', 'library@top#0', 'library@top#0', 'install', 'library@top#1']);
  });

  it('two calls into a document with no library yet share one install', async () => {
    const { connection, commands } = browserWithDocuments();
    await Promise.all([pageCall(connection, 'top', 'readyState'), pageCall(connection, 'top', 'metrics')]);
    expect(commands.filter((command) => command.args.length === 0)).toHaveLength(1);
  });

  it('sends the whole library with the call when the browser answers an install with no handle', async () => {
    const { connection, commands } = browserWithDocuments(() => ({ type: 'object' }));
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#0');
    await pageCall(connection, 'top', 'readyState');
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.declaration === LIBRARY_CALL ? 'whole' : 'by handle'))).toEqual(['install', 'whole', 'install', 'whole']);
  });

  it('sends the whole library when the document changes under the call twice', async () => {
    const { connection, commands, navigate } = browserWithDocuments((context) => {
      // Each install lands in a document a navigation replaces before the call that follows it.
      const handle = `library@${context}#stale`;
      navigate(context);
      return { type: 'object', handle };
    });
    await expect(pageCall(connection, 'top', 'readyState')).resolves.toBe('top#2');
    expect(commands.map((command) => (command.args.length === 0 ? 'install' : command.declaration === LIBRARY_CALL ? 'whole' : 'by handle'))).toEqual(['install', 'by handle', 'install', 'by handle', 'whole']);
  });

  it('installs again once the browser destroyed the context', async () => {
    const { connection, commands, destroy } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    destroy('top');
    await pageCall(connection, 'top', 'readyState');
    expect(commands.filter((command) => command.args.length === 0)).toHaveLength(2);
  });

  // The page holds no reference to the library: the dispatcher has no prototype a page could reach it through, and cannot be changed.
  it('installs a frozen dispatcher with no prototype', async () => {
    const { connection, commands } = browserWithDocuments();
    await pageCall(connection, 'top', 'readyState');
    const install = commands[0]!.declaration;
    const page = vm.createContext({ document: { readyState: 'complete' } });
    const dispatcher = vm.runInContext(`(${install})()`, page) as { call(name: string, json: string): Promise<unknown> };
    expect(Object.getPrototypeOf(dispatcher)).toBeNull();
    expect(Object.isFrozen(dispatcher)).toBe(true);
    await expect(dispatcher.call('readyState', '[]')).resolves.toBe('"complete"');
    // The call that follows runs the dispatcher it is handed as `this`, and nothing the page's globals name.
    const byHandle = vm.runInContext(`(${commands[1]!.declaration})`, page) as (this: unknown, name: string, json: string) => Promise<unknown>;
    await expect(byHandle.call(dispatcher, 'readyState', '[]')).resolves.toBe('"complete"');
  });
});
