import { defineRule, type ESTree, type SourceCode, type Variable } from '@oxlint/plugins';

type Callback = ESTree.Function | ESTree.ArrowFunctionExpression;
type TimerImport = 'setTimeout' | 'scheduler' | 'namespace';

const TIMERS_PROMISES = new Set(['node:timers/promises', 'timers/promises']);

/** Each reference to a timer import, keyed by its identifier node. */
type TimerImports = Map<ESTree.Node, TimerImport>;

function isCallback(node: ESTree.Node | undefined): node is Callback {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function propertyName(node: ESTree.Node): string | undefined {
  if (node.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return undefined;
  return node.property.name;
}

/** `setTimeout`, `globalThis.setTimeout`, or `window.setTimeout`. */
function isSetTimeout(callee: ESTree.Node): boolean {
  if (callee.type === 'Identifier') return callee.name === 'setTimeout';
  return (
    propertyName(callee) === 'setTimeout' &&
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window')
  );
}

/** The timer call under parentheses, `void`, `timer = ...`, and a trailing `.unref()`. */
function unwrapTimer(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  while (true) {
    if (current.type === 'ParenthesizedExpression') current = current.expression;
    else if (current.type === 'AssignmentExpression') current = current.right;
    else if (current.type === 'UnaryExpression' && current.operator === 'void') current = current.argument;
    else if (current.type === 'CallExpression' && propertyName(current.callee) === 'unref' && current.callee.type === 'MemberExpression') {
      current = current.callee.object;
    } else return current;
  }
}

/** The expressions a callback runs at its top level: expression statements, declarator initializers, and returns. */
function topLevelExpressions(fn: Callback): ESTree.Expression[] {
  const body = fn.body;
  if (body === null) return [];
  if (body.type !== 'BlockStatement') return [body];
  return body.body.flatMap((statement): ESTree.Expression[] => {
    if (statement.type === 'ExpressionStatement') return [statement.expression];
    if (statement.type === 'ReturnStatement') return statement.argument ? [statement.argument] : [];
    if (statement.type === 'VariableDeclaration') return statement.declarations.flatMap((declarator) => (declarator.init ? [declarator.init] : []));
    return [];
  });
}

/** True when the timer receives the executor's resolver or a callback that calls it. */
function resolvesWith(handler: ESTree.Node | undefined, resolve: Variable): boolean {
  const isResolver = (node: ESTree.Node | undefined) => resolve.references.some(({ identifier }) => identifier === node);
  if (!isCallback(handler)) return isResolver(handler);
  return topLevelExpressions(handler).some((expression) => expression.type === 'CallExpression' && isResolver(expression.callee));
}

/** A missing delay or a literal zero, including signed zero, only yields to the next macrotask. */
function isZeroDelay(delay: ESTree.Node | undefined): boolean {
  if (delay === undefined) return true;
  if (delay.type === 'UnaryExpression' && (delay.operator === '+' || delay.operator === '-')) delay = delay.argument;
  return delay.type === 'Literal' && delay.value === 0;
}

/**
 * A promise executor that only resolves from non-zero `setTimeout` calls. When
 * `resolve` is also used elsewhere (an event listener, a callback), the timer
 * is a cap on a real wait, not a sleep.
 */
function isSleepExecutor(executor: Callback, sourceCode: SourceCode): boolean {
  const param = executor.params[0];
  if (param?.type !== 'Identifier') return false;
  const resolve = sourceCode.getScope(executor).set.get(param.name);
  if (!resolve) return false;
  const timers = topLevelExpressions(executor)
    .map(unwrapTimer)
    .filter(
      (timer): timer is ESTree.CallExpression =>
        timer.type === 'CallExpression' &&
        isSetTimeout(timer.callee) &&
        resolvesWith(timer.arguments[0], resolve) &&
        !isZeroDelay(timer.arguments[1]),
    );
  if (timers.length === 0) return false;
  return resolve.references.every(({ identifier }) => timers.some((timer) => timer.range[0] <= identifier.range[0] && identifier.range[1] <= timer.range[1]));
}

/** Only references bound to the import count, even when a nested scope reuses its name. */
function collectTimerImports(program: ESTree.Program, sourceCode: SourceCode): TimerImports {
  const imports: TimerImports = new Map();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration' || !TIMERS_PROMISES.has(statement.source.value)) continue;
    for (const specifier of statement.specifiers) {
      let kind: TimerImport = 'namespace';
      if (specifier.type === 'ImportSpecifier') {
        const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
        if (imported !== 'setTimeout' && imported !== 'scheduler') continue;
        kind = imported;
      }
      const [binding] = sourceCode.getDeclaredVariables(specifier);
      if (!binding) continue;
      for (const { identifier } of binding.references) imports.set(identifier, kind);
    }
  }
  return imports;
}

/** `scheduler` or `timers.scheduler` bound to `node:timers/promises`. */
function isScheduler(node: ESTree.Node, imports: TimerImports): boolean {
  if (imports.get(node) === 'scheduler') return true;
  return node.type === 'MemberExpression' && propertyName(node) === 'scheduler' && imports.get(node.object) === 'namespace';
}

/** `sleep(ms)`, `timers.setTimeout(ms)`, or `scheduler.wait(ms)` from `node:timers/promises`. */
function isPromiseTimer(callee: ESTree.Node, imports: TimerImports): boolean {
  if (imports.get(callee) === 'setTimeout') return true;
  if (callee.type !== 'MemberExpression') return false;
  const name = propertyName(callee);
  if (name === 'wait') return isScheduler(callee.object, imports);
  return name === 'setTimeout' && imports.get(callee.object) === 'namespace';
}

/**
 * Bans real-time sleeps in tests: a promise whose executor only resolves from a
 * `setTimeout` with a non-zero delay, or a non-zero `node:timers/promises`
 * sleep. Sleeping and hoping the async work finished is the main source of CI
 * flakes under load.
 */
export const noTestSleep = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow wall-clock sleeps as synchronization in tests.' },
    messages: {
      sleep:
        'Do not sleep in tests. Wait on the event or condition with `vi.waitFor`, `expect.poll`, or a promise the code resolves, or use `vi.useFakeTimers()`. For a deliberate negative wait, a timer-contract test, a fake-timer-driven delay, or a fake modeling a slow dependency, add `// oxlint-disable-next-line e2e/no-test-sleep -- <reason>`.',
    },
  },
  createOnce(context) {
    let imports: TimerImports = new Map();
    return {
      Program(node) {
        imports = collectTimerImports(node, context.sourceCode);
      },
      CallExpression(node) {
        if (isPromiseTimer(node.callee, imports) && !isZeroDelay(node.arguments[0])) {
          context.report({ node, messageId: 'sleep' });
        }
      },
      NewExpression(node) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'Promise') return;
        const executor = node.arguments[0];
        if (isCallback(executor) && isSleepExecutor(executor, context.sourceCode)) context.report({ node, messageId: 'sleep' });
      },
    };
  },
});
