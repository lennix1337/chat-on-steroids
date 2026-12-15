import { recordedNativeIcon } from './recorded-native-icon.js';

/** Native static layouts decorate canonical Markdown nodes; they never replace their contents. */
type GroupKind = 'card' | 'row' | 'box' | 'col';
type LeafKind = 'title' | 'text' | 'caption' | 'badge' | 'divider' | 'list';
type Leaf = { kind: 'leaf'; role: LeafKind; source: Element; text: string };
type Part = Leaf | { kind: 'icon'; icon: SVGSVGElement } | { kind: 'spacer' } |
  { kind: 'group'; role: GroupKind; source: Element; children: Part[] };
const ROOT = '[data-d-component="card"], [data-d-component="row"], [data-d-component="box"][data-d-has-border]';
const GROUP = new Set<GroupKind>(['card', 'row', 'box', 'col']);
const LEAF = new Set<LeafKind>(['title', 'text', 'caption', 'badge', 'divider', 'list']);
const BLOCK = /^(p|div|h[1-6]|li|blockquote|ol|ul)$/;
const ACTIVE = 'button, input, select, textarea, form, iframe, object, embed, script, style, template, canvas, video, audio, img, [contenteditable], [role="button"]';
const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
const component = (node: Element): string => node.getAttribute('data-d-component') ?? '';

/** Bound a list's semantic field boundaries, not its CSS markers or generated numbering. */
function listItemText(node: Element): string | null {
  const parts: string[] = [];
  const stack: Array<{ node: Node; depth: number } | null> = [{ node, depth: 0 }];
  let visited = 0, chars = 0;
  while (stack.length) {
    const entry = stack.pop()!;
    if (entry === null) { parts.push(' '); continue; }
    const { node: n, depth } = entry;
    if (++visited > 2048 || depth > 48) return null;
    if (n.nodeType === 3) {
      const text = n.textContent ?? '';
      if ((chars += text.length) > 16000) return null;
      parts.push(text);
      continue;
    }
    if (n.nodeType !== 1) continue;
    const e = n as Element;
    if (e.matches('svg, [hidden], [aria-hidden="true"]')) continue;
    const block = BLOCK.test(e.localName) || ['caption', 'label'].includes(component(e));
    if (block) { parts.push(' '); stack.push(null); }
    for (let child = e.lastChild; child; child = child.previousSibling) stack.push({ node: child, depth: depth + 1 });
    if (stack.length > 2048) return null;
  }
  return normalize(parts.join(''));
}

function listMatches(source: Element, target: Element): boolean {
  if (!source.matches('ol, ul') || source.tagName !== target.tagName || source.querySelector('li li') || target.querySelector('li li')) return false;
  if (source.localName === 'ol' && (source.getAttribute('start') ?? '1') !== (target.getAttribute('start') ?? '1')) return false;
  const a = [...source.children], b = [...target.children];
  return a.length > 0 && a.length <= 64 && a.length === b.length && a.every((item, i) => {
    const text = listItemText(item);
    return item.localName === 'li' && b[i]?.localName === 'li' && text !== null && text === listItemText(b[i]!);
  });
}

function leafMatches(leaf: Leaf, node: Element): boolean {
  if (node.matches('.markdown-native-layout, .markdown-dil-card, .markdown-dil-panel, .markdown-dil-grid, .markdown-dil-steps, .markdown-dil-photo-row')) return false;
  if (leaf.role === 'divider') return node.localName === 'hr';
  if (leaf.role === 'list') return listMatches(leaf.source, node);
  if (leaf.role === 'title' && /^h[1-6]$/.test(leaf.source.localName)) {
    if (node.tagName !== leaf.source.tagName) return false;
  } else if (node.localName !== 'p') return false;
  const text = normalize(node.textContent ?? '');
  return leaf.text === text || (leaf.role === 'badge' && text === `(${leaf.text})`);
}

function layoutPlan(source: Element): { root: Part; leaves: Leaf[] } | null {
  if (source.closest('[hidden], [aria-hidden="true"]') || source.querySelector(ACTIVE + ', table, pre, [hidden], [data-d-component="grid"]')) return null;
  const leaves: Leaf[] = [];
  let nodes = 0, decorations = 0;
  const parse = (node: Element, depth: number): Part | null => {
    if (++nodes > 128 || depth > 10 || node.hasAttribute('hidden')) return null;
    const role = component(node);
    if (role === 'icon') {
      const icon = recordedNativeIcon(node);
      if (!icon || ++decorations > 24) return null;
      return { kind: 'icon', icon };
    }
    if (node.getAttribute('aria-hidden') === 'true') return null;
    if (role === 'spacer') {
      if (node.children.length || normalize(node.textContent ?? '')) return null;
      decorations++;
      return { kind: 'spacer' };
    }
    if (GROUP.has(role as GroupKind)) {
      if ([...node.childNodes].some(child => child.nodeType === 3 && normalize(child.textContent ?? ''))) return null;
      const children: Part[] = [];
      for (const child of node.children) {
        const item = parse(child, depth + 1);
        if (!item) return null;
        children.push(item);
      }
      return children.length ? { kind: 'group', role: role as GroupKind, source: node, children } : null;
    }
    if (!LEAF.has(role as LeafKind)) return null;
    const text = normalize(node.textContent ?? '');
    if (role === 'divider' && (text || node.children.length)) return null;
    if (role !== 'divider' && !text) return null;
    if (role !== 'list' && node.querySelector('[aria-hidden="true"]:not(svg), ol, ul')) return null;
    if (role === 'list' && [...node.querySelectorAll('[aria-hidden="true"]')].some(hidden => normalize(hidden.textContent ?? ''))) return null;
    const leaf: Leaf = { kind: 'leaf', role: role as LeafKind, source: node, text };
    leaves.push(leaf);
    return leaf;
  };
  const root = parse(source, 0);
  if (!root || root.kind !== 'group' || !leaves.length || leaves.length > 48) return null;
  // A bare one-line row is not a layout; a card containing a complete list is.
  if (root.role === 'row' && leaves.length < 2 && decorations === 0) return null;
  return { root, leaves };
}

/** Complete, uniquely matching spans only; use the existing canonical node for every field. */
export function restoreRecordedNativeLayouts(box: HTMLElement, drawing: ParentNode, classes: (source: Element) => string[]): void {
  const roots = [...drawing.querySelectorAll(ROOT)].filter(node => !node.parentElement?.closest(ROOT + ', [data-d-component="grid"], table, ol, ul, pre'));
  if (roots.length > 32) return;
  const nodes = [...box.children];
  if (nodes.length > 1000) return;
  const matches: Array<{ plan: NonNullable<ReturnType<typeof layoutPlan>>; start: number; end: number }> = [];
  for (const source of roots) {
    const plan = layoutPlan(source);
    if (!plan) continue;
    let start = -1;
    for (let i = 0; i <= nodes.length - plan.leaves.length; i++) {
      if (!plan.leaves.every((leaf, offset) => leafMatches(leaf, nodes[i + offset]!))) continue;
      if (start !== -1) { start = -2; break; }
      start = i;
    }
    if (start < 0) continue;
    matches.push({ plan, start, end: start + plan.leaves.length - 1 });
  }
  for (const match of matches) {
    const { plan, start, end } = match;
    // Duplicate or overlapping source claims cannot select a single native layout by order.
    if (matches.some(other => other !== match && other.start <= end && other.end >= start)) continue;
    const doc = box.ownerDocument;
    let next = start;
    const build = (part: Part): Element => {
      if (part.kind === 'icon') return part.icon;
      if (part.kind === 'spacer') { const spacer = doc.createElement('span'); spacer.className = 'markdown-native-layout-spacer'; spacer.setAttribute('aria-hidden', 'true'); return spacer; }
      if (part.kind === 'leaf') {
        const node = nodes[next++]!;
        node.classList.add(`markdown-native-layout-${part.role}`, ...classes(part.source));
        if (part.role === 'badge') node.classList.add('markdown-dil-badge');
        return node;
      }
      const group = doc.createElement('div');
      group.classList.add('markdown-native-layout', `markdown-native-layout-${part.role}`, ...classes(part.source));
      if (part.role === 'card') group.classList.add('markdown-dil-card');
      if (part.role === 'row') {
        group.classList.add('markdown-dil-row');
        if (part.source.getAttribute('data-d-align') === 'center') group.classList.add('markdown-native-layout-center');
        if (part.source.getAttribute('data-d-justify') === 'between') group.classList.add('markdown-dil-row-between');
      }
      if (part.source.hasAttribute('data-d-has-border') && part.role !== 'card') group.classList.add('markdown-native-layout-bordered');
      for (const child of part.children) group.append(build(child));
      return group;
    };
    // No node is moved before the whole span, field order and ambiguity have been checked.
    const anchor = doc.createComment('native-layout');
    nodes[start]!.before(anchor);
    anchor.replaceWith(build(plan.root));
  }
}
