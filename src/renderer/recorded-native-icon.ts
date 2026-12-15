/** Rebuild an inert, bounded native icon. No captured node, style, URL or handler is adopted. */
const SVG = 'http://www.w3.org/2000/svg';
const SHAPES = new Set(['g', 'path', 'line', 'rect', 'circle', 'ellipse', 'polyline', 'polygon']);
const GEOMETRY = new Set(['x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'width', 'height', 'stroke-width', 'opacity', 'stroke-opacity', 'fill-opacity']);
const PAINT = new Set(['fill', 'stroke']);
const TONES = new Set(['success', 'warning', 'danger', 'info', 'muted', 'accent']);
const NUMBER = /^-?(?:\d{1,4}(?:\.\d{1,6})?|\.\d{1,6})$/;
const coordinate = (value: string): boolean => NUMBER.test(value) && Math.abs(Number(value)) <= 1024;
const paint = (value: string): boolean => /^(?:none|currentColor|#[0-9a-f]{3,8})$/i.test(value);
const pathData = (value: string): boolean => {
  if (value.length > 3000 || !/^[Mm][MmZzLlHhVvCcSsQqTtAaEe0-9+.,\s-]*$/.test(value)) return false;
  const numbers = value.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
  return numbers.length > 0 && numbers.length <= 512 && numbers.every(raw => Number.isFinite(Number(raw)) && Math.abs(Number(raw)) <= 1024);
};

export function recordedNativeIcon(source: Element): SVGSVGElement | null {
  if (source.localName !== 'svg' || source.namespaceURI !== SVG || source.getAttribute('data-d-component') !== 'icon' || source.textContent?.trim()) return null;
  const viewBox = source.getAttribute('viewBox')?.trim().split(/[\s,]+/) ?? [];
  if (viewBox.length !== 4 || !viewBox.every(coordinate) || Number(viewBox[2]) < 1 || Number(viewBox[3]) < 1 ||
      Number(viewBox[2]) / Number(viewBox[3]) > 16 || Number(viewBox[3]) / Number(viewBox[2]) > 16) return null;
  const doc = source.ownerDocument;
  let count = 0, chars = 0, shapes = 0;
  const copy = (node: Element, root = false, depth = 0): SVGElement | null => {
    if (++count > 48 || depth > 8 || node.namespaceURI !== SVG || (!root && !SHAPES.has(node.localName))) return null;
    const target = doc.createElementNS(SVG, node.localName);
    if (!root && node.localName !== 'g') shapes++;
    for (const attr of [...node.attributes]) {
      const { name, value } = attr;
      if (/^on/i.test(name) || /(?:^|:)href$/i.test(name) || /url\s*\(|javascript:|https?:|data:/i.test(value)) return null;
      if (root && ['viewBox', 'width', 'height'].includes(name)) continue;
      let allowed = false;
      if (name === 'style') {
        // Legacy raw captures may carry a declared color/size, but never replay style geometry.
        if (!root || value.split(';').some(part => part.trim() && !/^\s*(?:color|width|height)\s*:/.test(part))) return null;
        continue;
      }
      if (GEOMETRY.has(name)) {
        allowed = coordinate(value);
        if (name.endsWith('opacity')) allowed &&= Number(value) >= 0 && Number(value) <= 1;
        if (name === 'stroke-width') allowed &&= Number(value) >= 0 && Number(value) <= 32;
        if (['r', 'rx', 'ry', 'width', 'height'].includes(name)) allowed &&= Number(value) >= 0;
      }
      else if (PAINT.has(name)) allowed = paint(value);
      else if (name === 'd' && node.localName === 'path') allowed = pathData(value);
      else if (name === 'points' && ['polyline', 'polygon'].includes(node.localName)) {
        const points = value.trim().split(/[\s,]+/);
        allowed = points.length >= 4 && points.length <= 256 && points.length % 2 === 0 && points.every(coordinate);
      } else if (name === 'stroke-linecap') allowed = /^(butt|round|square)$/.test(value);
      else if (name === 'stroke-linejoin') allowed = /^(miter|round|bevel)$/.test(value);
      else if (name === 'fill-rule' || name === 'clip-rule') allowed = /^(nonzero|evenodd)$/.test(value);
      else if (/^(transform|stroke-dasharray|clip-path|mask|filter|display|visibility|vector-effect|stroke-miterlimit)$/.test(name)) return null; // not yet represented exactly
      else continue; // presentation metadata is handled by app-owned classes only
      if (!allowed || (chars += value.length) > 4096) return null;
      target.setAttribute(name, value);
    }
    for (const child of node.children) {
      const safe = copy(child, false, depth + 1);
      if (!safe) return null;
      target.append(safe);
    }
    return target;
  };
  const icon = copy(source, true) as SVGSVGElement | null;
  if (!icon || !shapes) return null;
  icon.setAttribute('viewBox', viewBox.join(' '));
  if (!icon.hasAttribute('fill')) icon.setAttribute('fill', 'currentColor');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  icon.classList.add('markdown-native-icon');
  const tone = source.getAttribute('data-cos-tone');
  if (tone && TONES.has(tone)) icon.classList.add('markdown-presentation-tone-' + tone);
  const size = source.getAttribute('data-d-size') ?? source.getAttribute('data-cos-size');
  if (size && /^(xs|sm|md|lg|xl|2xl|3xl)$/.test(size)) icon.classList.add('markdown-native-icon-' + size);
  return icon;
}

/** Only exact authored text and an unambiguous edge position may acquire an icon. */
export function restoreRecordedEdgeIcons(target: Element, source: Element): void {
  const normalize = (node: Element): string => (node.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (normalize(target) !== normalize(source) || source.closest('[hidden], [aria-hidden="true"], pre, code, script, style, template') ||
      target.closest('pre, code, kbd, .katex') || target.querySelector('.markdown-native-icon')) return;
  const icons = [...source.querySelectorAll('svg[data-d-component="icon"]')];
  if (!icons.length || icons.length > 4 || source.querySelector('[hidden], button, input, select, textarea, script, style, template, [role="button"], [contenteditable]')) return;
  const walker = source.ownerDocument.createTreeWalker(source, 4);
  const words: Node[] = [];
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.textContent?.trim()) continue;
    if ((text.parentElement?.closest('[aria-hidden="true"]'))) return;
    words.push(text);
    if (words.length > 512) return;
  }
  const before: SVGSVGElement[] = [], after: SVGSVGElement[] = [];
  for (const sourceIcon of icons) {
    if (sourceIcon.parentElement?.closest('[aria-hidden="true"], a, button, pre, code, kbd, [role="button"], [contenteditable]')) continue;
    const icon = recordedNativeIcon(sourceIcon);
    if (!icon) continue;
    if (!words.length || words.every(word => !!(sourceIcon.compareDocumentPosition(word) & 4))) before.push(icon);
    else if (words.every(word => !!(sourceIcon.compareDocumentPosition(word) & 2))) after.push(icon);
  }
  target.prepend(...before);
  target.append(...after);
}
