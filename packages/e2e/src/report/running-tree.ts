/**
 * The running part of the list reporter's live window: each running file,
 * its tests with a ticking clock, each test's finished steps, and its current
 * step with the model turns and tool calls so far and the turn in flight.
 * Padded to the bottom of the screen, so the summary sits there and never
 * moves as calls come and go.
 */

import { bounded, F_POINTER, fitColumns, formatTime, terminalColumns, terminalRows, withActor, type Colors } from './format.ts';
import { currentStep, type CurrentStep, type FileGroup, type PausedTest, type RunningTest, type SetupInFlight } from './list-model.ts';
import { eventLine, heldStepRows, quotedLabel, stepLine } from './list-steps.ts';
import { REPAINT_INTERVAL_MS, WIDTH_MARGIN } from './live-window.ts';

type RunningTreeOptions = {
  readonly setup?: readonly SetupInFlight[];
  readonly paused?: PausedTest | undefined;
  readonly footer?: readonly string[];
};

const F_DOWN_RIGHT = '↳';
const F_TREE_MIDDLE = '├──';
const F_TREE_END = '└──';
/**
 * Spinner for the turn in flight: an asterisk blooming and folding back.
 * Centered dingbats, unlike six-dot braille, which sits in the top-left of
 * its cell.
 */
const SPINNER_FRAMES = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];
/** Frames each spinner glyph holds; the bloom reads better slower than the shimmer. */
const SPINNER_HOLD_FRAMES = 2;
/** Frames the shimmer rests after each sweep across the status word. */
const SHIMMER_REST_FRAMES = 6;

/** Indentation of a running test's detail (steps, calls) under its row. */
const DETAIL_INDENT = '       ';
/**
 * Rows the window spends outside the running tests and the summary: its
 * blank lines, the `… more running` marker, and a margin above the prompt.
 */
const CHROME_ROWS = 6;
/** Blank rows framing the block: above the running area, between it and the summary, and under the summary. */
export const FRAME_ROWS = 3;
/**
 * Rows the running area keeps once the log has grown down to it: one file
 * row, one test row, its current step, the calls the window shows, the turn
 * in flight, and a few finished steps. Until then the area reaches the bottom
 * of the screen; from then on it never shrinks below what it once needed, so
 * the summary stays put instead of jumping as calls come and go.
 */
const RESERVED_ROWS = 14;
/**
 * Most recent calls of a step the window shows; older ones fold into the
 * `… earlier calls` marker so a tall terminal does not fill with model turns.
 */
const MAX_EVENTS = 6;

/**
 * A bright highlight sweeping over `word` one character per frame, resting a
 * few frames between sweeps: the status word reads as alive without moving.
 */
function shimmer(pc: Colors, word: string, frame: number): string {
  const chars = [...word];
  const head = frame % (chars.length + SHIMMER_REST_FRAMES);
  return chars
    .map((char, index) => {
      const distance = Math.abs(index - head);
      if (distance === 0) return pc.bold(pc.white(char));
      if (distance === 1) return pc.white(char);
      return pc.dim(char);
    })
    .join('');
}

/**
 * Pads the running area down to the bottom of the screen: to `fill`, the rows
 * left under the log once the summary has its own, or to `reserved` when the
 * log has grown past that point and the block scrolls it instead.
 */
export function padToScreen(lines: string[], reserved: number, fill: number): void {
  const height = Math.max(reserved, fill);
  while (lines.length < height) lines.push('');
}

/** `… N earlier things` folding rows that do not fit. */
function foldMarker(pc: Colors, count: number, noun: string): string {
  return pc.dim(`… ${count} earlier ${noun}${count === 1 ? '' : 's'}`);
}

export class RunningTree {
  /** High-water mark of the running area's rows; the window pads up to it. */
  private reservedRows = RESERVED_ROWS;

  constructor(
    private readonly pc: Colors,
    private readonly badge: (target: string) => string,
  ) {}

  /**
   * The window's rows: running files and tests with their detail, then the
   * summary. The block must fit the screen, because repainting more rows
   * than the terminal has breaks the cursor-up erase: rows left after the
   * summary go to the running tests, each test's detail shares what remains
   * once every test has its own row, and tests that still do not fit fold
   * into one `more running` marker. `room` is the screen under the permanent
   * log. The window is padded so the summary and keys stay at the bottom.
   *
   * The attach ID is shown in place of the clock on the held test's row.
   * Held steps are shown below that row. Rows are reserved for the footer
   * first. The held test is listed first among the running tests. Space is
   * set aside for its held steps before rows are given to the other tests.
   */
  render(
    running: readonly RunningTest[],
    summary: readonly string[],
    now: number,
    room: number,
    { setup = [], paused, footer = [] }: RunningTreeOptions = {},
  ): string[] {
    const { pc } = this;
    const active = new Map<FileGroup, RunningTest[]>();
    for (const test of running.toSorted((a, b) => Number(b === paused?.test) - Number(a === paused?.test))) {
      const tests = active.get(test.group);
      if (tests === undefined) active.set(test.group, [test]);
      else tests.push(test);
    }
    const capacity = Math.max(0, terminalRows() - summary.length - CHROME_ROWS - footer.length);
    let budget = capacity;
    const columns = terminalColumns() - WIDTH_MARGIN;
    const promptRows = paused?.event.steps.length ?? 0;
    const perTest = Math.max(
      0,
      Math.floor((budget - promptRows - active.size - running.length) / Math.max(1, running.length)),
    );
    const lines: string[] = [];
    let hidden = 0;
    for (const step of setup) {
      if (budget <= 0) break;
      lines.push(
        `${pc.bold(pc.yellow(` ${F_POINTER} `))}${pc.dim(step.verb)} ${step.subject} ${this.clock(now - step.startedMs)}`,
      );
      budget -= 1;
    }
    for (const [group, tests] of active) {
      if (budget < 2) {
        hidden += tests.length;
        continue;
      }
      const progress = pc.dim(` ${group.lines.length}/${group.planned ?? '?'}`);
      lines.push(
        `${pc.bold(pc.yellow(` ${F_POINTER} `))}${this.badge(group.target)} ${bounded(group.file)}${progress}`,
      );
      budget -= 1;
      tests.forEach((test, index) => {
        if (budget < 1) {
          hidden += 1;
          return;
        }
        const glyph = index === tests.length - 1 ? F_TREE_END : F_TREE_MIDDLE;
        const held = paused?.test === test ? paused : undefined;
        if (held === undefined) {
          lines.push(`${pc.bold(pc.yellow(`   ${glyph} `))}${test.title} ${this.clock(now - test.startedMs)}`);
        } else {
          const { attachId } = held.event;
          const id = `(${attachId})`;
          const prefix = `   ${glyph} `;
          const titleWidth = columns - prefix.length - id.length - 1;
          const title = fitColumns(test.title, titleWidth);

          lines.push(`${pc.bold(pc.yellow(prefix))}${title} ${pc.bold(pc.cyan(id))}`);
        }
        budget -= 1;
        const rows = held === undefined ? perTest : perTest + promptRows;
        const detail = this.detailRows(test, Math.min(MAX_EVENTS, rows), Math.min(rows, budget), now, held);
        lines.push(...detail);
        budget -= detail.length;
      });
    }
    if (hidden > 0) lines.push(pc.dim(`   … ${hidden} more running`));
    this.reservedRows = Math.min(capacity, Math.max(this.reservedRows, lines.length));
    padToScreen(lines, this.reservedRows, room - FRAME_ROWS - summary.length - footer.length);
    return ['', ...lines, '', ...summary, '', ...footer];
  }

  /** The one ticking clock of a running test, on its row. */
  private clock(elapsedMs: number): string {
    return this.pc.bold(this.pc.yellow(formatTime(Math.max(0, elapsedMs))));
  }

  /**
   * Formats the finished steps, current step, and held steps under a test.
   * The current and held steps are given space first. The remaining rows
   * are for finished steps. The oldest are folded into one marker if needed.
   */
  private detailRows(test: RunningTest, maxEvents: number, budget: number, now: number, held: PausedTest | undefined): string[] {
    const maxWidth = terminalColumns() - WIDTH_MARGIN - DETAIL_INDENT.length;
    const prompt = held === undefined ? [] : heldStepRows(this.pc, held.event, maxWidth).slice(0, budget);
    const current = [...this.stepRows(test, maxEvents, budget - prompt.length, now), ...prompt];
    const room = budget - current.length;
    const rendered = (test.ran ?? test.steps).map((step) => stepLine(this.pc, step, { maxWidth, depth: step.groups.length }));
    let finished: string[] = [];
    if (room > 0) {
      const folded = rendered.length - room + 1;
      finished = folded > 1 ? [foldMarker(this.pc, folded, 'step'), ...rendered.slice(folded)] : rendered;
    }
    return [...finished, ...current].map((row) => `${DETAIL_INDENT}${row}`);
  }

  /**
   * The current step of a running pair and, for an agent step, its calls and
   * the work in flight, at most `budget` rows. Older calls fold into one
   * marker. No clock here: the test row above carries the one clock, so the
   * eye has a single moving number per running test.
   */
  private stepRows(test: RunningTest, maxEvents: number, budget: number, now: number): string[] {
    const { pc } = this;
    const current = currentStep(test);
    if (current === undefined) return [];
    const rows = [pc.dim(`${F_DOWN_RIGHT} ${withActor(current.actor, current.api)} ${quotedLabel(current.label)}`)];
    if (current.kind !== 'agent') return rows.slice(0, budget);
    const overflow = current.events.length - maxEvents;
    if (overflow > 0) rows.push(`  ${foldMarker(pc, overflow, 'call')}`);
    const maxWidth = terminalColumns() - WIDTH_MARGIN - DETAIL_INDENT.length - 2;
    for (const event of overflow > 0 ? current.events.slice(overflow) : current.events) {
      rows.push(`  ${eventLine(pc, event, { maxWidth })}`);
    }
    rows.push(`  ${waitingRow(pc, now, waitingWord(current))}`);
    return rows.slice(0, budget);
  }

}

/**
 * The status word for a running agent step: `Replaying` while the trace cache
 * has it with no model in the loop; `Observing` or `Acting` while the step
 * announced a screen read or an action and no event has ended it yet (a
 * device snapshot or tap takes seconds); otherwise the model has the turn and
 * the word is `Thinking`.
 */
function waitingWord(current: Pick<CurrentStep, 'replaying' | 'activity'>): string {
  if (current.replaying) return 'Replaying';
  if (current.activity === 'observe') return 'Observing';
  if (current.activity === 'action') return 'Acting';
  return 'Thinking';
}

/** The work in flight: a spinner and a shimmering status word; see `waitingWord`. */
export function waitingRow(pc: Colors, now: number, word: string): string {
  const frame = Math.floor(now / REPAINT_INTERVAL_MS);
  const spinner = pc.cyan(SPINNER_FRAMES[Math.floor(frame / SPINNER_HOLD_FRAMES) % SPINNER_FRAMES.length]!);
  return `${spinner} ${shimmer(pc, word, frame)}`;
}
