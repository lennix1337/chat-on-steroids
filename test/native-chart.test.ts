import { JSDOM } from 'jsdom';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { renderNativeChart } from '../src/renderer/native-chart.js';

let dom: JSDOM;
beforeAll(() => {
  dom = new JSDOM('<!doctype html><html></html>');
  Object.assign(globalThis, { document: dom.window.document });
});
afterAll(() => dom.window.close());
const render = (chart: unknown) => renderNativeChart(JSON.stringify({ charts_widget_v2: { content: chart } }), 'en-US');
const line = { chartType: 'line', xKey: 'year', series: [{ dataKey: 'a', label: 'A', valueSuffix: '%' }, { dataKey: 'b', label: 'B', valueSuffix: '%' }], data: [{ year: 2020, a: -2, b: 5 }, { year: 2021, a: 4, b: 0 }, { year: 2024, a: 9, b: 3 }], xAxisScale: 'linear' };

it('draws both exact line series, negative values, and a proportional numeric x axis', () => {
  const figure = render(line)!;
  expect(figure.querySelectorAll('polyline')).toHaveLength(2);
  const points = [...figure.querySelectorAll('circle')];
  expect(points).toHaveLength(6);
  const [first, second, third] = points.slice(0, 3).map(point => Number(point.getAttribute('cx')));
  expect((second! - first!) / (third! - first!)).toBeCloseTo(0.25);
  expect(figure.getAttribute('aria-label')).toContain('2020: A -2%, B 5%');
  expect(points[0]!.querySelector('title')?.textContent).toBe('2020 — A: -2%');
});

it('draws scatter without connecting unrelated points', () => {
  const figure = render({ ...line, chartType: 'scatter' })!;
  expect(figure.querySelectorAll('circle')).toHaveLength(6);
  expect(figure.querySelector('polyline')).toBeNull();
});

it('draws grouped bar values on either side of the zero baseline', () => {
  const figure = render({ ...line, chartType: 'bar', xAxisScale: undefined })!;
  const bars = [...figure.querySelectorAll('rect')];
  expect(bars).toHaveLength(6);
  expect(Number(bars[0]!.getAttribute('y'))).toBeGreaterThan(Number(bars[3]!.getAttribute('y')));
  expect(Number(bars[0]!.getAttribute('height'))).toBeGreaterThan(0);
});

it('draws proportional pie slices, including a single full slice and zero values', () => {
  const pie = { chartType: 'pie', nameKey: 'name', valueKey: 'value', series: [{ dataKey: 'value' }], data: [{ name: 'A', value: 1 }, { name: 'B', value: 3 }, { name: 'C', value: 0 }] };
  const figure = render(pie)!;
  expect(figure.querySelectorAll('path')).toHaveLength(2);
  expect(figure.querySelector('path')?.getAttribute('d')).toContain(' 0 0 1 ');
  expect(figure.querySelectorAll('path')[1]!.getAttribute('d')).toContain(' 0 1 1 ');
  expect(figure.getAttribute('aria-label')).toContain('C: 0');
  expect(render({ ...pie, data: [{ name: 'Full', value: 2 }] })?.querySelectorAll('circle')).toHaveLength(1);
  expect(render({ ...pie, data: [{ name: 'Empty', value: 0 }] })).toBeNull();
});

it('rejects invalid or unsupported semantics instead of drawing misleading data', () => {
  for (const chart of [
    { ...line, yAxisMin: 0 }, { ...line, yAxisMax: 2 }, { ...line, yAxisMax: '20' },
    { ...line, series: [{ dataKey: 'a', band: { lower: 0 } }] },
    { ...line, series: [{ dataKey: 'a' }, { dataKey: 'a' }] },
    { ...line, data: [{ year: '2020', a: 2, b: 3 }] },
    { ...line, data: [{ year: 2020, a: '2', b: 3 }] },
    { ...line, data: [{ year: 2020, a: 2 }] },
    { ...line, data: Array.from({ length: 65 }, () => line.data[0]) },
    { ...line, chartType: 'unknown' }, { ...line, layout: 'vertical' }
  ]) expect(render(chart)).toBeNull();
  expect(renderNativeChart('{bad', 'en-US')).toBeNull();
  expect(renderNativeChart(' '.repeat(16001), 'en-US')).toBeNull();
});

it('never interprets labels or provider handler fields as markup, URL, or executable content', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const figure = render({ ...line, series: [{ dataKey: 'a', label: payload, onClick: 'alert(1)' }], data: [{ year: 2020, a: 4 }], meta: { footer: payload }, onClick: 'alert(1)' })!;
  expect(figure.textContent).toContain(payload);
  expect(figure.querySelector('img, script, foreignObject, [onclick], [onerror], [href]')).toBeNull();
  expect(figure.querySelector('svg')?.namespaceURI).toBe('http://www.w3.org/2000/svg');
});
