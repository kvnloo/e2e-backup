import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { ToolExecutionOptions, ToolSet } from 'ai';
import { z } from 'zod';
import { createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import { isRuntimeHardStop, type ExecutorNode, type ActionContext } from '@e2e-dev/core/lib/agent/executor';
import { projectTree, redactNode, type NodeRedaction } from '@e2e-dev/core/lib/agent/observation';
import { imagePointToViewport } from '@e2e-dev/core/lib/agent/point-tap';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import { grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import type { ScreenOutput, ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { diagnosticCall, type EngineCall, type LocatorExpression, type SemanticNode, type TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { codedMessage, ConfigurationError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { projectEntry } from '@e2e-dev/core/lib/internal/paths';
import { abortError, cancelledError } from '@e2e-dev/core/lib/internal/time';
import { artifactFile, requireScreenshot } from '@e2e-dev/core/lib/run/artifacts';
import { describeExpression, roleQuery, testIdQuery, textQuery } from '@e2e-dev/core/lib/locator/expression';
import type { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import type { AgentTool, Role } from '@e2e-dev/core/lib/types';
import { recordingTools, type RecordingControls } from './recording.ts';
import { SessionTestLines, type TestLineFills } from './test-lines.ts';
import { runCodeTool, type RunCodeSession } from './run-code.ts';
import { sessionHints, type SessionGateway } from './surface.ts';
import { FAILED_TOOL_OUTPUT } from './tools.ts';

const MAX_LOCATE_NODES = 10;
export function isGrammarVerb(name: string): boolean {
  return GRAMMAR_TOOL_NAMES.has(name);
}

export interface SessionCatalog {
  readonly tools: ToolSet;
  readonly readOnly: ReadonlySet<string>;
  readonly project: ReadonlySet<string>;
  readonly context: ActionContext;
  readonly lines: SessionTestLines;
}

export interface CatalogOptions {
  readonly gateway?: SessionGateway | undefined;
  readonly context: ActionContext;
  readonly screen: ScreenPresenter;
  readonly locator: Pick<LocatorEngine, 'readAllNow' | 'operation'> & { forAgent(): Pick<LocatorEngine, 'readAllNow'> };
  readonly session: {
    readonly artifacts: Pick<TargetSession['artifacts'], 'screenshot'>;
    readonly windows?: Pick<TargetSession['windows'], 'addressable' | 'list' | 'focus'> | undefined;
    readonly fileApp?: boolean | undefined;
  };
  readonly tools: Readonly<Record<string, AgentTool>>;
  readonly redaction: NodeRedaction;
  readonly projectRoot: string;
  readonly attemptDir?: string;
  readonly recorder: RecordingControls | undefined;
  readonly appBase?: { readonly href: string; readonly origin: string } | undefined;
  readonly fills?: TestLineFills | undefined;
  readonly testRan?: string | undefined;
  readonly attached?: boolean | undefined;
  readonly hasAgent?: boolean | undefined;
  /** Whether to record and print test lines (and serve `locate` and `test_lines`); default true. */
  readonly testLines?: boolean | undefined;
  /** Whether the session was opened ad-hoc via `open_session { engine }` with no config file. */
  readonly adHoc?: boolean | undefined;
  readonly warn: (message: string) => void;
  readonly onActionFailed?: ((cause: unknown) => void) | undefined;
  readonly formatError?: ((text: string) => string) | undefined;
  readonly onRunCodeFailed?: ((code: string, cause: unknown) => void) | undefined;
  readonly runCode?: RunCodeSession | undefined;
}

export function createSessionCatalog(options: CatalogOptions): SessionCatalog {
  const { screen, locator, attemptDir } = options;
  const gateway = options.gateway ?? 'mcp';
  const recordTestLines = options.testLines !== false;
  const lines = new SessionTestLines({
    query: locateQuery,
    resolve: (expression) => locator.readAllNow(expression),
    isPrimary: async () => {
      const { windows } = options.session;
      if (windows === undefined || !windows.addressable) return undefined;
      const { screens, activeId, primaryId } = await windows.list(diagnosticCall(locator.operation()));
      if (screens.length === 0) return true;
      return primaryId !== undefined && primaryId === activeId;
    },
    redact: options.redaction.redact,
    pointOf: (x, y) => {
      const shot = screen.latestScreenshot;
      return shot === undefined ? undefined : imagePointToViewport({ x, y }, shot.pixels, shot.viewport);
    },
    appBase: options.appBase,
    fills: options.fills,
    testRan: options.testRan,
    attached: options.attached,
    hasAgent: options.hasAgent,
    gateway,
  });
  const context = recordTestLines ? lines.watch(options.context) : options.context;
  const { observe: _diffObserve, ...verbs } = grammarTools(context, {
    screen,
    onActionFailed: options.onActionFailed,
    ...(options.formatError === undefined ? {} : { formatError: options.formatError }),
    ...(attemptDir === undefined ? {} : { saveScreenshot: (file: string) => saveScreenshot(options, attemptDir, file) }),
  });
  const recording = options.recorder === undefined ? {} : recordingTools(options.recorder);
  const windows = options.session.windows;
  const builtIn: ToolSet = {
    observe: fullObserveTool(context, screen),
    ...(recordTestLines ? lines.wrap(verbs) : verbs),
    ...(windows?.addressable === true
      ? {
          activate: activateTool(windows, locator, context, screen, {
            lines: recordTestLines ? lines : undefined,
            formatError: options.formatError,
            onActionFailed: options.onActionFailed,
          }),
        }
      : {}),
    ...(recordTestLines ? { locate: locateTool(locator, options.redaction, options.session.fileApp ? () => options.context.observe() : undefined) } : {}),
    ...(options.runCode === undefined
      ? {}
      : {
          run_code: runCodeTool({
            ...options.runCode,
            gateway,
            context,
            screen,
            ...(recordTestLines ? { record: (passed) => lines.ran(passed) } : { testLines: false, lean: options.adHoc === true }),
            ...(options.formatError === undefined ? {} : { formatError: options.formatError }),
            onFailed: options.onRunCodeFailed,
          }),
        }),
    ...(recordTestLines ? { test_lines: lines.tool() } : {}),
    ...recording,
  };
  const defined = options.tools;
  const readOnly = new Set(['observe', 'screenshot', ...(recordTestLines ? ['locate', 'test_lines'] : [])]);
  const project: ToolSet = {};
  for (const [name, tool] of Object.entries(createProjectTools(context, defined))) {
    if (Object.hasOwn(builtIn, name)) {
      options.warn(`project tool "${name}" is not served ${sessionHints(gateway).servedIn}: the name belongs to a built-in session tool`);
      continue;
    }
    project[name] = tool;
    if (defined[name]?.annotations.mutates === false) readOnly.add(name);
  }
  return { tools: { ...builtIn, ...project }, readOnly, project: new Set(Object.keys(project)), context, lines };
}

async function saveScreenshot(
  options: Pick<CatalogOptions, 'projectRoot' | 'session' | 'locator' | 'redaction'>,
  attemptDir: string,
  file: string,
): Promise<string> {
  const found = projectEntry(options.projectRoot, path.resolve(options.projectRoot, file));
  if (found === 'outside') throw new ConfigurationError('POLICY_DENIED', `${JSON.stringify(file)} is outside the project root; screenshots are saved inside the project`);
  if (found === 'unresolvable') {
    throw new ConfigurationError('INVALID_ARGUMENT', `${JSON.stringify(file)} cannot be resolved under the project root (a symlink loop, an unreadable directory, or a malformed name)`);
  }
  if (found === 'hidden') {
    throw new ConfigurationError('POLICY_DENIED', `${JSON.stringify(file)} is a hidden file or sits under a hidden directory; screenshots are never saved there`);
  }
  const { onDisk: destination, relative } = found;
  if (options.redaction.redact(relative) !== relative) {
    throw new ConfigurationError('POLICY_DENIED', 'screenshot paths cannot contain a secret value');
  }
  if (options.session.fileApp) {
    throw new ConfigurationError('POLICY_DENIED', 'the screenshot tool takes no screenshot of an app opened from a file');
  }

  const operation = options.locator.operation();
  if (operation.signal.aborted) throw abortError(operation.signal, cancelledError);
  const source = artifactFile(
    attemptDir,
    await requireScreenshot(options.session.artifacts, 'the screenshot tool')(
      path.basename(destination, path.extname(destination)),
      operation,
    ),
  );
  if (operation.signal.aborted) {
    rmSync(source, { force: true });
    throw abortError(operation.signal, cancelledError);
  }
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  rmSync(source, { force: true });
  return destination;
}

function activateTool(
  windows: Pick<TargetSession['windows'], 'list' | 'focus'>,
  locator: Pick<LocatorEngine, 'operation'>,
  context: Pick<ActionContext, 'observe'>,
  screen: Pick<ScreenPresenter, 'present' | 'showingPixels'>,
  options: {
    readonly lines?: Pick<SessionTestLines, 'noLine'> | undefined;
    readonly formatError?: ((text: string) => string) | undefined;
    readonly onActionFailed?: ((cause: unknown) => void) | undefined;
  },
): ToolSet[string] {
  const present = async (lead: string): Promise<ScreenOutput> =>
    screen.present(await context.observe({ pixels: screen.showingPixels }), { lead, expectChange: false });

  return {
    description:
      'Bring the active window (and its app) to the front without closing or reopening the session. Use it when a background desktop shortcut or action needs the app in front.',
    inputSchema: z.object({}).strict(),
    execute: async (_args: Record<string, never>, call: ToolExecutionOptions<unknown>) => {
      const op = (): EngineCall => {
        const base = locator.operation();
        return call.abortSignal === undefined ? base : { ...base, signal: AbortSignal.any([base.signal, call.abortSignal]) };
      };
      try {
        const listed = await windows.list(op());
        const target = listed.activeId ?? listed.primaryId ?? listed.screens[0]?.id;
        if (target === undefined) {
          throw new TestError('ACTION_FAILED', 'no open window to activate');
        }
        await windows.focus(target, op(), { foreground: true });
        const title = listed.screens.find((item) => item.id === target)?.title;
        const baseLead = title !== undefined && title !== '' ? `Activated window ${JSON.stringify(title)}.` : 'Activated the window.';
        const note = options.lines?.noLine('activate', 'foreground activation has no test equivalent');
        const lead = note === undefined ? baseLead : `${baseLead}\n${note}`;
        return { screen: await present(lead), [FAILED_TOOL_OUTPUT]: false };
      } catch (cause) {
        if (isRuntimeHardStop(cause)) throw cause;
        const detail = codedMessage(cause);
        const lead = `activate failed: ${options.formatError === undefined ? detail : options.formatError(detail)}`;
        let reobserved: ScreenOutput;
        try {
          reobserved = await present(lead);
        } catch {
          reobserved = lead;
        }
        options.onActionFailed?.(cause);
        return { screen: reobserved, [FAILED_TOOL_OUTPUT]: true };
      }
    },
    toModelOutput: ({ output }: { readonly output: { readonly screen: ScreenOutput; readonly [FAILED_TOOL_OUTPUT]: boolean } }) => {
      if (typeof output.screen === 'string') {
        return { type: output[FAILED_TOOL_OUTPUT] ? ('error-text' as const) : ('text' as const), value: output.screen };
      }
      return {
        type: 'content' as const,
        value: [
          { type: 'text' as const, text: output.screen.text },
          {
            type: 'file' as const,
            data: { type: 'data' as const, data: Buffer.from(output.screen.pixels.data).toString('base64') },
            mediaType: output.screen.pixels.mediaType,
          },
        ],
      };
    },
  };
}
function fullObserveTool(context: Pick<ActionContext, 'observe'>, screen: Pick<ScreenPresenter, 'initial'>): ToolSet[string] {
  return {
    description:
      'Look at the whole current screen: each node with its id, role, name, and state. On a large screen, hidden nodes and long runs of like nodes are counted on one line each; read those with run_code. Action results report only what changed since the last screen; call this to see the whole screen again, or after waiting for something in progress.',
    inputSchema: z.object({}).strict(),
    execute: async () => screen.initial(await context.observe()),
  };
}

function locateTool(locator: CatalogOptions['locator'], redaction: NodeRedaction, checkScreen: (() => Promise<unknown>) | undefined): ToolSet[string] {
  return {
    description:
      'Try a semantic locator against the live screen before writing it into a test. It runs screen.getByRole(role, name), getByText, getByLabel, getByPlaceholder, or getByTestId, and returns how many nodes match and which, plus the test code to use. Exactly one of role, text, label, placeholder, or testId; name narrows a role query. Matching is exact unless exact is false.',
    inputSchema: z.object({
      role: z.string().min(1).optional().describe('ARIA role, e.g. "button", "textbox", "link"'),
      name: z.string().min(1).optional().describe('Accessible name, with role'),
      text: z.string().min(1).optional(),
      label: z.string().min(1).optional(),
      placeholder: z.string().min(1).optional(),
      testId: z.string().min(1).optional(),
      exact: z.boolean().optional().describe('false for substring, case-insensitive matching'),
    }).strict(),
    execute: async (args: LocateArgs) => {
      const query = locateQuery(args);
      if (checkScreen) await checkScreen();
      const nodes = await locator.forAgent().readAllNow(query.expression);
      if (checkScreen) await checkScreen();
      return describeLocate(query, nodes.length, nodes.slice(0, MAX_LOCATE_NODES), redaction);
    },
  };
}

export interface LocateArgs {
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly text?: string | undefined;
  readonly label?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly testId?: string | undefined;
  readonly exact?: boolean | undefined;
}

export interface LocateQuery {
  readonly expression: LocatorExpression;
  readonly code: string;
  readonly notFound: string;
}

export function locateQuery(args: LocateArgs): LocateQuery {
  const exact = args.exact !== false;
  const { role, name, text, label, placeholder, testId } = args;
  const given = [role, text, label, placeholder, testId].filter((value) => value !== undefined).length;
  if (given !== 1) {
    throw new ConfigurationError('INVALID_ARGUMENT', 'locate needs exactly one of role, text, label, placeholder, or testId');
  }
  const notFound = `Check the accessible name in the observation (observe)${exact ? ', or loosen the match with exact: false' : ''}.`;
  if (role !== undefined) {
    const options = name === undefined ? '' : `, ${JSON.stringify(name)}${exact ? '' : ', { exact: false }'}`;
    return {
      expression: roleQuery(role as Role, name === undefined ? undefined : { name, exact }, undefined),
      code: `screen.getByRole(${JSON.stringify(role)}${options})`,
      notFound: name !== undefined && CONTENT_NAMED_ROLES.has(role) ? contentNameNotFound(role, name, exact) : notFound,
    };
  }
  if (name !== undefined) throw new ConfigurationError('INVALID_ARGUMENT', 'name only narrows a role query');
  if (testId !== undefined) return { expression: testIdQuery(testId, undefined, undefined), code: `screen.getByTestId(${JSON.stringify(testId)})`, notFound };
  const options = exact ? '' : `, { exact: false }`;
  if (text !== undefined) return { expression: textQuery('text', text, { exact }, undefined), code: `screen.getByText(${JSON.stringify(text)}${options})`, notFound };
  if (label !== undefined) return { expression: textQuery('label', label, { exact }, undefined), code: `screen.getByLabel(${JSON.stringify(label)}${options})`, notFound };
  return { expression: textQuery('placeholder', placeholder!, { exact }, undefined), code: `screen.getByPlaceholder(${JSON.stringify(placeholder)}${options})`, notFound };
}

const CONTENT_NAMED_ROLES: ReadonlySet<string> = new Set(['status', 'alert', 'listitem']);

function contentNameNotFound(role: string, name: string, exact: boolean): string {
  const quoted = JSON.stringify(name);
  const article = /^[aeiou]/.test(role) ? 'an' : 'a';
  const text = `screen.getByText(${quoted}${exact ? '' : ', { exact: false }'})`;
  return `A role query matches the accessible name only, and observe shows ${article} ${role} by its text in its place. If ${quoted} is that text, use screen.getByRole(${JSON.stringify(role)}).filter({ hasText: ${quoted} }) or ${text}.${exact ? ' Otherwise loosen the match with exact: false.' : ''}`;
}

export function describeLocate(query: LocateQuery, count: number, nodes: readonly SemanticNode[], redaction: NodeRedaction): string {
  const lines = [`${count === 1 ? '1 node matches' : `${count} nodes match`} ${describeExpression(query.expression)}.`];
  if (count === 1) lines.push(`Use: ${query.code}`);
  else if (count === 0) lines.push(`A test using this locator would fail with LOCATOR_NOT_FOUND. ${query.notFound}`);
  else lines.push(`A test action on ${query.code} would fail with LOCATOR_AMBIGUOUS. Narrow it with a name, getByRole(role, name), .filter({ hasText }), .first(), or .nth(i), or scope it under a container.`);
  for (const node of nodes) lines.push(`- ${describeNode(projectTree(redactNode(node, redaction)))}`);
  if (count > nodes.length) lines.push(`- and ${count - nodes.length} more`);
  return lines.join('\n');
}

function describeNode(node: ExecutorNode): string {
  const parts = [node.role ?? 'node'];
  if (node.name !== undefined && node.name !== '') parts.push(JSON.stringify(node.name));
  if (node.text !== undefined && node.text !== '' && node.text !== node.name) parts.push(`text ${JSON.stringify(node.text)}`);
  if (node.value !== undefined) parts.push(`value ${JSON.stringify(node.value)}`);
  const states = Object.entries(node.states ?? {})
    .filter(([key, value]) => value === true && key !== 'empty')
    .map(([key]) => key);
  if (states.length > 0) parts.push(`[${states.join(', ')}]`);
  return parts.join(' ');
}
