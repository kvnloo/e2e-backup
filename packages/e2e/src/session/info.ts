/**
 * Structured session snapshots, opening texts, catalog projections, and
 * call-result metadata shared by `SessionHost`, the CLI daemon, and the IPC
 * wire protocol.
 */

import type { ResolvedConfig, ResolvedTarget } from '@e2e-dev/core/lib/config/resolve';
import type { ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import type { HeldTestAttachment } from '../run/step-attachment-wire.ts';
import { isGrammarVerb, type SessionCatalog } from '../session-tools/catalog.ts';
import { runCodeApi, type RunCodeSession } from '../session-tools/run-code.ts';
import { sessionSecretLines } from '../session-tools/secrets.ts';
import type { ToolContract } from '../session-tools/tool-contract.ts';
import { catalogLine, catalogTool, describeToolDetail, toolContract, toolSignature, unavailableSessionTool, type McpToolResult } from '../session-tools/tools.ts';
import type { SessionHints } from '../session-tools/surface.ts';
import { appLines } from './app-lines.ts';

/** Summary of one live session, for `e2e session list`. */
export interface SessionInfo {
  readonly id: string;
  readonly kind: 'standalone' | 'attached';
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly actions: number;
  readonly openedAt: string;
  readonly lastActivityAt: string;
  readonly outputDir?: string | undefined;
}

/** A session's opening text and metadata. */
export interface OpenSessionResult {
  readonly id: string;
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly outputDir?: string | undefined;
  readonly text: string;
}

/** A session's catalog or one tool's contract, with the text that renders it. */
export type CatalogInfo =
  | {
      readonly kind: 'list';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tools: readonly ToolContract[];
    }
  | {
      readonly kind: 'detail';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tool: ToolContract;
    };

/** What a close reports: whether a session was open to close, and what happened. */
export interface SessionClose {
  readonly closed: boolean;
  readonly text: string;
}

/** Tool call result plus session metadata and classified error details. */
export interface CallResultWithMeta {
  readonly sessionId: string;
  readonly outputDir?: string | undefined;
  readonly result: McpToolResult;
  readonly errorCode?: string | undefined;
  readonly errorCategory?: ErrorCategory | undefined;
}

/** Builds the catalog or single-tool contract for a standalone session. */
export function standaloneCatalogInfo(
  session: {
    readonly id: string;
    readonly targetName: string;
    readonly catalog: SessionCatalog;
    readonly redact: (text: string) => string;
  },
  hints: SessionHints,
  tool: string | undefined,
): CatalogInfo {
  if (tool === undefined) {
    const lines = Object.entries(session.catalog.tools).map(([name, spec]) =>
      catalogLine(name, spec, session.catalog.readOnly.has(name)),
    );
    const text = [
      `Session ${session.id} on target "${session.targetName}": ${Object.keys(session.catalog.tools).length} tools. Run one with ${hints.callSyntax}; ${hints.toolDetailExample()} shows a tool's arguments.`,
      ...lines,
    ].join('\n');
    return {
      kind: 'list',
      sessionId: session.id,
      target: session.targetName,
      text,
      tools: Object.entries(session.catalog.tools).map(([name, spec]) =>
        toolContract(name, spec, session.catalog.readOnly.has(name), session.catalog.project.has(name), session.redact),
      ),
    };
  }
  const found = catalogTool(session.catalog, tool);
  if (found === undefined) throw unavailableSessionTool(session.targetName, session.catalog, tool, hints.gateway);
  return {
    kind: 'detail',
    sessionId: session.id,
    target: session.targetName,
    text: describeToolDetail(tool, found, session.catalog.readOnly.has(tool)),
    tool: toolContract(tool, found, session.catalog.readOnly.has(tool), session.catalog.project.has(tool), session.redact),
  };
}

/** Builds the catalog or single-tool contract for an attached held-test session. */
export async function attachedCatalogInfo(
  session: {
    readonly id: string;
    readonly targetName: string;
    readonly attachment: Pick<HeldTestAttachment, 'opening' | 'detail'>;
  },
  hints: SessionHints,
  tool: string | undefined,
): Promise<CatalogInfo> {
  if (tool !== undefined) {
    const detail = await session.attachment.detail(tool);
    return { kind: 'detail', sessionId: session.id, target: session.targetName, text: detail.text, tool: detail.tool };
  }
  const { catalog, tools } = session.attachment.opening;
  const text = [
    `Session ${session.id} on target "${session.targetName}": ${catalog.length} tools. ` +
      `Run one with ${hints.callSyntax}. Use ${hints.toolDetailExample()} to see a tool's arguments.`,
    ...catalog,
  ].join('\n');
  return { kind: 'list', sessionId: session.id, target: session.targetName, text, tools };
}

/** What a standalone session's opening text names. */
export interface StandaloneOpening {
  readonly id: string;
  readonly target: ResolvedTarget;
  /** Where the session's config came from. */
  readonly origin: string;
  readonly headed: boolean;
  readonly catalog: SessionCatalog;
  /** The names of the services the session's attempt reaches. */
  readonly services: readonly string[];
  /** What the engine logged while the session opened its pinned app. */
  readonly opened: readonly string[];
  readonly runCode: RunCodeSession;
}

/** The summary, the catalog, and the line that names the screen, after how the session's test ran when it ran one. */
export function standaloneOpeningText(
  session: StandaloneOpening,
  config: ResolvedConfig,
  hints: SessionHints,
  screen: string,
  outcome: string | undefined,
): string {
  const { target, catalog } = session;
  const engine = target.engine;
  const lines = [
    ...(outcome === undefined ? [] : [outcome, '']),
    `Session ${session.id} open on target "${target.name}" (platform ${target.platform}, engine ${engine.name} ${engine.version}), ${session.headed ? 'headed' : 'headless'}; ${session.origin}`,
  ];
  lines.push(...appLines(target, outcome !== undefined, session.services, session.opened));
  lines.push(...sessionSecretLines(config));
  lines.push(hints.passSession(session.id));
  // The actions go by name and arguments alone: there are many, each says what it does, and `tools` holds the rest.
  const entries = Object.entries(catalog.tools);
  const isAction = (name: string): boolean => isGrammarVerb(name) && name !== 'observe';
  const actions = entries.filter(([name]) => isAction(name));
  lines.push(
    `Tools (run one with ${hints.callSyntax}; ${hints.toolDetailExample()} shows a tool's arguments):`,
    ...entries.filter(([name]) => !isAction(name) && name !== 'run_code').map(([name, tool]) => catalogLine(name, tool, catalog.readOnly.has(name))),
    ...(actions.length === 0 ? [] : [`- Single actions, each on a node id (target) or a point of the latest screenshot (x, y); ${hints.toolsName} lists what each does: ${actions.map(([name, tool]) => toolSignature(name, tool)).join('; ')}.`]),
  );
  const runCode = catalog.tools['run_code'];
  if (runCode !== undefined) {
    lines.push(`- ${toolSignature('run_code', runCode)}: JavaScript with loops, variables, and return values. Use it for most of the work: one call that reads, computes, acts, and asserts, in place of many single actions. A read's value shows in the result unless the code returns or logs. Its API:`, ...runCodeApi(session.runCode, hints.gateway).map((line) => `  ${line}`));
  }
  lines.push(
    `Node ids ("n42") come from the newest observation; an older id works only when exactly one node on the newest screen reads like its node. Every action prints the test line that repeats it. ${hints.closeWhenDone}`,
    hints.writingGuide,
  );
  return `${lines.join('\n')}\n\n${screen}`;
}

/** The summary of an attached session, how to detach, its catalog, and the held test's screen. */
export function attachedOpeningText(
  id: string,
  opening: Pick<HeldTestAttachment['opening'], 'target' | 'summary' | 'catalog' | 'observation'>,
  hints: SessionHints,
): string {
  return [
    `Session ${id} open on target "${opening.target}". ${opening.summary}`,
    hints.detachHint,
    hints.passSession(id),
    `Run a tool with ${hints.callSyntax}. Use ${hints.toolDetailExample()} to see its arguments.`,
    ...opening.catalog,
    hints.writingGuide,
    '',
    opening.observation,
  ].join('\n');
}
