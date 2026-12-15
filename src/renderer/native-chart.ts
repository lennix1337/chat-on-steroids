/** Static, revision-bound chart rendering. All geometry is computed locally from
 * canonical chart data; no captured HTML, provider handlers, URLs or code run. */
const NS = 'http://www.w3.org/2000/svg';
const COLORS = ['#2878c8', '#b65b19', '#19866b', '#9364c6', '#c44574', '#76862d'];
const PIE_COLORS = [...COLORS, '#237d99', '#97594e', '#5569b7', '#a57717', '#6a7c90', '#9b4589', '#497642', '#327c78', '#7a5e45', '#ae5353'];
const KEY = /^[\w-]{1,48}$/;
const MAX_ROWS = 64;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const shortText = (value: unknown, max = 120): value is string => typeof value === 'string' && value.length <= max;
const own = (obj: Record<string, unknown>, key: string): unknown => Object.hasOwn(obj, key) ? obj[key] : undefined;
const validKey = (value: unknown): value is string => typeof value === 'string' && KEY.test(value);

interface Series { key: string; label: string; prefix: string; suffix: string; compact: boolean }
function seriesOf(value: unknown): Series | null {
  if (!record(value) || !validKey(value.dataKey) || value.band !== undefined ||
      (value.label !== undefined && !shortText(value.label)) ||
      (value.valuePrefix !== undefined && !shortText(value.valuePrefix, 12)) ||
      (value.valueSuffix !== undefined && !shortText(value.valueSuffix, 12)) ||
      (value.valueFormat !== undefined && value.valueFormat !== 'compact')) return null;
  return { key: value.dataKey, label: typeof value.label === 'string' ? value.label : value.dataKey,
    prefix: typeof value.valuePrefix === 'string' ? value.valuePrefix : '',
    suffix: typeof value.valueSuffix === 'string' ? value.valueSuffix : '', compact: value.valueFormat === 'compact' };
}

function svgElement<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, text?: string): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}
function html<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function tip(node: SVGElement, text: string): void { node.append(svgElement('title', {}, text)); }
function displayLabel(label: string, limit: number): string {
  const chars = Array.from(label);
  return chars.length <= limit ? label : `${chars.slice(0, limit - 1).join('')}…`;
}

function frame(height: number): { figure: HTMLElement; svg: SVGSVGElement } {
  const figure = html('figure');
  figure.className = 'markdown-dil-chart markdown-native-chart';
  const svg = svgElement('svg', { viewBox: `0 0 640 ${height}`, width: '640', height, 'aria-hidden': 'true' });
  svg.style.display = 'block'; svg.style.width = '100%'; svg.style.height = 'auto';
  figure.append(svg);
  return { figure, svg };
}
function legend(figure: HTMLElement, entries: { label: string; color: string }[]): void {
  const list = html('ul'); list.className = 'markdown-native-chart-legend';
  list.style.display = 'flex'; list.style.flexWrap = 'wrap'; list.style.gap = '4px 16px';
  list.style.listStyle = 'none'; list.style.padding = '0';
  for (const entry of entries) {
    const item = html('li'); const swatch = html('span');
    swatch.style.display = 'inline-block'; swatch.style.width = '10px'; swatch.style.height = '10px';
    swatch.style.marginInlineEnd = '6px'; swatch.style.borderRadius = '2px'; swatch.style.backgroundColor = entry.color;
    swatch.setAttribute('aria-hidden', 'true'); item.append(swatch, document.createTextNode(entry.label)); list.append(item);
  }
  figure.append(list);
}
function footer(figure: HTMLElement, chart: Record<string, unknown>): void {
  if (record(chart.meta) && shortText(chart.meta.footer, 500)) {
    const note = html('p', chart.meta.footer); note.className = 'markdown-dil-chart-note'; figure.append(note);
  }
}

/** Accept only explicit, bounded numeric data and supported visual semantics. */
export function renderNativeChart(raw: string, language: string): HTMLElement | null {
  if (raw.length > 16000) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return null; }
  if (!record(decoded) || !record(decoded.charts_widget_v2) || !record(decoded.charts_widget_v2.content)) return null;
  const chart = decoded.charts_widget_v2.content;
  if (!Array.isArray(chart.data) || chart.data.length === 0 || chart.data.length > MAX_ROWS || !chart.data.every(record) ||
      !Array.isArray(chart.series) || chart.series.length === 0 || chart.series.length > COLORS.length) return null;
  const series = chart.series.map(seriesOf);
  if (series.some(value => value === null)) return null;
  const specs = series as Series[];
  if (new Set(specs.map(spec => spec.key)).size !== specs.length) return null;
  let format: Intl.NumberFormat, compact: Intl.NumberFormat;
  try {
    format = new Intl.NumberFormat(language, { maximumSignificantDigits: 15 });
    compact = new Intl.NumberFormat(language, { notation: 'compact', maximumFractionDigits: 1 });
  } catch { return null; }
  const valueLabel = (value: number, spec: Series, axis = false): string => `${spec.prefix}${(axis && spec.compact ? compact : format).format(value)}${spec.suffix}`;
  if (chart.chartType === 'pie') {
    if (!validKey(chart.nameKey) || !validKey(chart.valueKey) || specs.length !== 1 || specs[0]!.key !== chart.valueKey || chart.data.length > 16) return null;
    const spec = specs[0]!;
    const slices = chart.data.map(row => ({ label: own(row, chart.nameKey as string), value: own(row, chart.valueKey as string) }));
    if (slices.some(slice => !shortText(slice.label) || !finite(slice.value) || slice.value < 0)) return null;
    const items = slices as { label: string; value: number }[];
    const sum = items.reduce((acc, item) => acc + item.value, 0);
    if (sum <= 0) return null;
    const { figure, svg } = frame(240);
    let angle = -Math.PI / 2;
    const center = 320, cy = 120, radius = 108;
    for (const [i, item] of items.entries()) {
      if (!item.value) continue;
      const end = angle + 2 * Math.PI * item.value / sum;
      const color = PIE_COLORS[i]!;
      const point = (a: number) => `${center + Math.cos(a) * radius} ${cy + Math.sin(a) * radius}`;
      const part = item.value === sum ? svgElement('circle', { cx: center, cy, r: radius, fill: color }) :
        svgElement('path', { d: `M ${center} ${cy} L ${point(angle)} A ${radius} ${radius} 0 ${end - angle > Math.PI ? 1 : 0} 1 ${point(end)} Z`, fill: color });
      tip(part, `${item.label}: ${valueLabel(item.value, spec)}`); svg.append(part); angle = end;
    }
    figure.setAttribute('role', 'img');
    figure.setAttribute('aria-label', items.map(item => `${item.label}: ${valueLabel(item.value, spec)}`).join('; '));
    legend(figure, items.map((item, i) => ({ label: `${item.label}: ${valueLabel(item.value, spec)}`, color: PIE_COLORS[i]! })));
    footer(figure, chart); return figure;
  }
  if (!['line', 'scatter', 'bar'].includes(String(chart.chartType)) || !validKey(chart.xKey) ||
      (chart.layout !== undefined && chart.layout !== 'horizontal') ||
      (chart.xAxisScale !== undefined && chart.xAxisScale !== 'linear') ||
      (chart.xAxisScale === 'linear' && chart.chartType === 'bar') ||
      (chart.xAxisLabel !== undefined && !shortText(chart.xAxisLabel)) ||
      (chart.axisLabel !== undefined && !shortText(chart.axisLabel))) return null;
  const type = chart.chartType;
  const rows = chart.data.map(row => ({ x: own(row, chart.xKey as string), ys: specs.map(spec => own(row, spec.key)) }));
  if (rows.some(row => !(shortText(row.x) || finite(row.x)) || !row.ys.every(finite))) return null;
  const data = rows as { x: string | number; ys: number[] }[];
  const linear = chart.xAxisScale === 'linear' || type === 'scatter';
  if (linear && data.some(row => !finite(row.x))) return null;
  const all = data.flatMap(row => row.ys);
  const low = Math.min(...all), high = Math.max(...all);
  const min = chart.yAxisMin === undefined ? Math.min(0, low) : chart.yAxisMin;
  let max = chart.yAxisMax === undefined ? Math.max(0, high) : chart.yAxisMax;
  if (min === max && chart.yAxisMax === undefined) max = (max as number) + 1;
  if (!finite(min) || !finite(max) || max <= min || min > low || max < high || (type === 'bar' && (min > 0 || max < 0))) return null;
  const { figure, svg } = frame(300);
  const left = 96, right = 620, top = 14, bottom = 242, width = right - left, height = bottom - top;
  const y = (value: number) => bottom - (value - min) / (max - min) * height;
  const xMin = linear ? Math.min(...data.map(row => row.x as number)) : 0;
  const xMax = linear ? Math.max(...data.map(row => row.x as number)) : 0;
  const group = width / data.length;
  const x = (row: typeof data[number], i: number) => linear ? xMax === xMin ? (left + right) / 2 : left + ((row.x as number) - xMin) / (xMax - xMin) * width :
    type === 'bar' ? left + group * (i + 0.5) : data.length === 1 ? (left + right) / 2 : left + i / (data.length - 1) * width;
  const xLabel = (row: typeof data[number]) => String(row.x);
  const label = (px: number, py: number, value: string, anchor: string) => svgElement('text', { x: px, y: py, 'font-size': 12, fill: 'currentColor', 'text-anchor': anchor }, value);
  const sharedUnits = specs.every(spec => spec.prefix === specs[0]!.prefix && spec.suffix === specs[0]!.suffix);
  for (let tick = 0; tick <= 4; tick++) {
    const value = min + (max - min) * tick / 4;
    const py = y(value);
    svg.append(svgElement('line', { x1: left, x2: right, y1: py, y2: py, stroke: 'currentColor', opacity: 0.14 }));
    const exact = sharedUnits ? valueLabel(value, specs[0]!) : format.format(value);
    const text = sharedUnits ? valueLabel(value, specs[0]!, true) : format.format(value);
    const shown = text.length > 13 ? (sharedUnits ? `${specs[0]!.prefix}${compact.format(value)}${specs[0]!.suffix}` : compact.format(value)) : text;
    const axis = label(left - 9, py + 4, shown, 'end'); tip(axis, exact); svg.append(axis);
  }
  if (min < 0 && max > 0) svg.append(svgElement('line', { x1: left, x2: right, y1: y(0), y2: y(0), stroke: 'currentColor', opacity: 0.4 }));
  const ticks = linear ? [...new Set(data.map(row => row.x as number))].sort((a, b) => a - b).map(value => ({ x: value, ys: [] as number[] })) : data;
  const step = Math.max(1, Math.ceil(ticks.length / 7));
  for (const [i, row] of ticks.entries()) {
    if (i % step !== 0 && i !== ticks.length - 1) continue;
    const value = xLabel(row), px = x(row, i);
    const axis = label(px, bottom + 19, displayLabel(value, 12), px === left ? 'start' : px === right ? 'end' : 'middle');
    tip(axis, value); svg.append(axis);
  }
  if (typeof chart.xAxisLabel === 'string') svg.append(label((left + right) / 2, 286, chart.xAxisLabel, 'middle'));
  if (typeof chart.axisLabel === 'string') {
    const axis = label(12, (top + bottom) / 2, chart.axisLabel, 'middle');
    axis.setAttribute('transform', `rotate(-90 12 ${(top + bottom) / 2})`); svg.append(axis);
  }
  for (const [s, spec] of specs.entries()) {
    const color = COLORS[s]!;
    if (type === 'line') svg.append(svgElement('polyline', { points: data.map((row, i) => `${x(row, i)},${y(row.ys[s]!)}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }));
    for (const [i, row] of data.entries()) {
      const px = x(row, i), py = y(row.ys[s]!);
      const barWidth = group * 0.8 / specs.length;
      const shape = type === 'bar' ? svgElement('rect', { x: px - group * 0.4 + s * barWidth, y: Math.min(py, y(0)), width: barWidth * 0.9, height: Math.abs(py - y(0)), rx: 2, fill: color }) :
        svgElement('circle', { cx: px, cy: py, r: type === 'scatter' ? 4 : 3, fill: color });
      tip(shape, `${xLabel(row)} — ${spec.label}: ${valueLabel(row.ys[s]!, spec)}`); svg.append(shape);
    }
  }
  figure.setAttribute('role', 'img');
  figure.setAttribute('aria-label', data.map(row => `${xLabel(row)}: ${specs.map((spec, i) => `${spec.label} ${valueLabel(row.ys[i]!, spec)}`).join(', ')}`).join('; '));
  legend(figure, specs.map((spec, i) => ({ label: spec.label, color: COLORS[i]! })));
  footer(figure, chart); return figure;
}
