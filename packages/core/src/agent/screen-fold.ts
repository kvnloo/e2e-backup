const FOLD_RUN = 12;
const FOLD_CONTROL_RUN = 60;
const FOLD_NAV_RUN = 30;
const MAX_NAV_ITEM_LINES = 5;
const MAX_NAV_RUN_LINES = 120;
const CONTROLS: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'disclosure', 'menubutton', 'colorwell', 'incrementor', 'key',
]);
const NAV_ITEMS: ReadonlySet<string> = new Set(['treeitem', 'listitem']);
const NAV_LANDMARKS: ReadonlySet<string> = new Set(['navigation', 'complementary']);
const CONTENT_FEED_ROLES: ReadonlySet<string> = new Set(['heading', 'paragraph', 'article']);
const FOLD_HEAD = 6;
const FOLD_TAIL = 2;
const MAX_LINES = 250;
const MAX_CHARS = 24_000;

const NODE_LINE = /^( *)#(\S+)(?: (\S+))?/;
const STATES = /\[([^\]]*)\]$/;
const TEST_ID = /\btestid="(?:[^"\\]|\\.)*"/g;
const COLUMN_ATTR = /\bcolumn="(?:[^"\\]|\\.)*"/;
const DATA_CELL_ROLES: ReadonlySet<string> = new Set(['cell', 'textbox']);
const NESTED_ROW_ROLES: ReadonlySet<string> = new Set(['treeitem', 'row']);
const MARKED_STATES: readonly string[] = ['focused', 'selected'];
const MAX_MARKED = 3;

interface ListedNode {
  readonly depth: number;
  readonly role: string;
  readonly line: string;
  readonly hidden: boolean;
  readonly marks: readonly string[];
  readonly children: ListedNode[];
}

export interface FoldedListing {
  readonly text: string;
  readonly shown: number;
  readonly total: number;
  readonly overLimit: boolean;
}

function roleOf(token: string | undefined): string {
  if (token === undefined || token.startsWith('"') || token.startsWith('[') || token.includes('=')) return '';
  return token;
}

function parseListing(text: string): { readonly roots: ListedNode[]; readonly notes: string[] } {
  const roots: ListedNode[] = [];
  const notes: string[] = [];
  const stack: ListedNode[] = [];
  for (const line of text.split('\n')) {
    const match = NODE_LINE.exec(line);
    if (match === null) {
      if (line.trim() !== '') notes.push(line);
      continue;
    }
    const states = STATES.exec(line)?.[1]?.split(' ') ?? [];
    const node: ListedNode = {
      depth: match[1]?.length ?? 0,
      role: roleOf(match[3]),
      line,
      hidden: states.includes('hidden'),
      marks: MARKED_STATES.filter((state) => states.includes(state)),
      children: [],
    };
    while (stack.length > 0 && (stack.at(-1)?.depth ?? 0) >= node.depth) stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
    stack.push(node);
  }
  return { roots, notes };
}

function subtreeSize(node: ListedNode): number {
  let size = 1;
  for (const child of node.children) size += subtreeSize(child);
  return size;
}

function visibleSubtreeSize(node: ListedNode): number {
  if (node.hidden) return 0;
  let size = 1;
  let hasHidden = false;
  for (const child of node.children) {
    if (child.hidden) hasHidden = true;
    else size += visibleSubtreeSize(child);
  }
  return size + (hasHidden ? 1 : 0);
}

function visibleSignature(node: ListedNode): string {
  const parts: string[] = [];
  const collect = (current: ListedNode): void => {
    if (current.hidden) return;
    parts.push(current.line.replace(/^\s*#\S+\s*/, '').replace(TEST_ID, '').replace(STATES, '').replace(/\s+/g, ' ').trim());
    for (const child of current.children) collect(child);
  };
  collect(node);
  return parts.join('\n');
}

function hasContentFeedRole(node: ListedNode): boolean {
  if (node.hidden) return false;
  return CONTENT_FEED_ROLES.has(node.role) || node.children.some(hasContentFeedRole);
}

function isMultiColumnRow(node: ListedNode): boolean {
  let cells = 0;
  const count = (current: ListedNode): boolean => {
    for (const child of current.children) {
      if (child.hidden || NESTED_ROW_ROLES.has(child.role)) continue;
      if (COLUMN_ATTR.test(child.line) || DATA_CELL_ROLES.has(child.role)) {
        cells += 1;
        if (cells >= 2) return true;
        continue;
      }
      if (count(child)) return true;
    }
    return false;
  };
  return count(node);
}

function foldThreshold(
  role: string,
  run: readonly ListedNode[],
  inNavLandmark: boolean,
  inDesktopWindow: boolean,
  remainingNavLines: number,
): { readonly limit: number; readonly navLines: number } {
  if (CONTROLS.has(role)) return { limit: FOLD_CONTROL_RUN, navLines: 0 };
  if (!NAV_ITEMS.has(role) || run.length <= FOLD_RUN || run.length > FOLD_NAV_RUN) return { limit: FOLD_RUN, navLines: 0 };
  if (!inNavLandmark && !inDesktopWindow) return { limit: FOLD_RUN, navLines: 0 };
  if (role === 'listitem' && run.some(hasContentFeedRole)) return { limit: FOLD_RUN, navLines: 0 };
  if (role === 'treeitem' && run.some(isMultiColumnRow)) return { limit: FOLD_RUN, navLines: 0 };
  let totalLines = 0;
  const signatures = new Set<string>();
  for (const node of run) {
    const lines = visibleSubtreeSize(node);
    if (lines > MAX_NAV_ITEM_LINES) return { limit: FOLD_RUN, navLines: 0 };
    totalLines += lines;
    if (totalLines > remainingNavLines) return { limit: FOLD_RUN, navLines: 0 };
    signatures.add(visibleSignature(node));
  }
  return signatures.size > run.length / 2 ? { limit: FOLD_NAV_RUN, navLines: totalLines } : { limit: FOLD_RUN, navLines: 0 };
}

function holdsMark(node: ListedNode, marks: ReadonlySet<string>): boolean {
  return node.marks.some((mark) => marks.has(mark)) || node.children.some((child) => !child.hidden && holdsMark(child, marks));
}

function markingStates(roots: readonly ListedNode[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  const count = (node: ListedNode): void => {
    if (node.hidden) return;
    for (const mark of node.marks) counts.set(mark, (counts.get(mark) ?? 0) + 1);
    for (const child of node.children) count(child);
  };
  for (const root of roots) count(root);
  return new Set([...counts].filter(([, carried]) => carried <= MAX_MARKED).map(([mark]) => mark));
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

export function foldListing(text: string): FoldedListing {
  const { roots, notes } = parseListing(text);
  const marks = markingStates(roots);
  const out: { readonly line: string; readonly node: boolean }[] = [];
  let remainingNavLines = MAX_NAV_RUN_LINES;
  const pad = (depth: number): string => ' '.repeat(depth);
  const renderSiblings = (siblings: readonly ListedNode[], depth: number, inNavLandmark: boolean, inDesktopWindow: boolean): void => {
    const shown = siblings.filter((sibling) => !sibling.hidden);
    let index = 0;
    while (index < shown.length) {
      const role = shown[index]?.role ?? '';
      let end = index;
      while (end < shown.length && shown[end]?.role === role) end += 1;
      const run = shown.slice(index, end);
      const { limit, navLines } = foldThreshold(role, run, inNavLandmark, inDesktopWindow, remainingNavLines);
      if (run.length > limit) {
        let folded: ListedNode[] = [];
        const flush = (): void => {
          if (folded.length === 0) return;
          const lines = folded.reduce((sum, node) => sum + subtreeSize(node), 0);
          out.push({ line: `${pad(depth)}… ${plural(folded.length, `more ${role === '' ? 'node' : role}`)} like these (${plural(lines, 'line')} folded)`, node: false });
          folded = [];
        };
        run.forEach((node, at) => {
          if (at < FOLD_HEAD || at >= run.length - FOLD_TAIL || holdsMark(node, marks)) {
            flush();
            render(node, inNavLandmark, inDesktopWindow);
          } else {
            folded.push(node);
          }
        });
        flush();
      } else {
        remainingNavLines -= navLines;
        for (const node of run) render(node, inNavLandmark, inDesktopWindow);
      }
      index = end;
    }
    const hidden = siblings.filter((sibling) => sibling.hidden).reduce((sum, sibling) => sum + subtreeSize(sibling), 0);
    if (hidden > 0) out.push({ line: `${pad(depth)}… ${plural(hidden, 'hidden node')} (scrolled out or collapsed)`, node: false });
  };
  const render = (node: ListedNode, inNavLandmark: boolean, inDesktopWindow: boolean): void => {
    out.push({ line: node.line, node: true });
    renderSiblings(
      node.children,
      node.depth + 1,
      inNavLandmark || NAV_LANDMARKS.has(node.role),
      inDesktopWindow || (node.depth === 0 && node.role === 'window'),
    );
  };
  renderSiblings(roots, 0, false, false);
  const total = roots.reduce((sum, root) => sum + subtreeSize(root), 0);
  const capLine = (left: number): string => `… ${plural(left, 'more line')} not shown.`;
  const noteChars = notes.reduce((sum, note) => sum + note.length + 1, 0);
  const fits = (lines: number, chars: number): boolean => lines + notes.length <= MAX_LINES && chars + noteChars <= MAX_CHARS;
  let kept = 0;
  let chars = 0;
  while (kept < out.length && fits(kept + 1, chars + (out[kept]?.line.length ?? 0) + 1)) {
    chars += (out[kept]?.line.length ?? 0) + 1;
    kept += 1;
  }
  if (kept < out.length) {
    while (kept > 0 && !fits(kept + 1, chars + capLine(out.length - kept).length + 1)) {
      kept -= 1;
      chars -= (out[kept]?.line.length ?? 0) + 1;
    }
  }
  const listed = out.slice(0, kept);
  const lines = listed.map((entry) => entry.line);
  if (kept < out.length) lines.push(capLine(out.length - kept));
  return { text: [...lines, ...notes].join('\n'), shown: listed.filter((entry) => entry.node).length, total, overLimit: text.split('\n').length > MAX_LINES || text.length > MAX_CHARS };
}
