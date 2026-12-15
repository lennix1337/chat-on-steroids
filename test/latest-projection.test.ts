import { expect, it, vi } from 'vitest';
import { latestProjection } from '../src/main/latest-projection.js';

it('coalesces a synchronous burst and only reads the latest presentation', async () => {
  let current = 0;
  const read = vi.fn(async () => current);
  const publish = vi.fn();
  const failed = vi.fn();
  const notify = latestProjection(read, publish, failed);
  for (let i = 1; i <= 100; i++) { current = i; notify(); }
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(100));
  expect(read).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
});

it('does not publish an obsolete in-flight snapshot or start another concurrent read', async () => {
  let current = 1;
  let finish!: (value: number) => void;
  const read = vi.fn(async () => current).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const publish = vi.fn();
  const notify = latestProjection(read, publish, vi.fn());
  notify();
  await Promise.resolve();
  for (let i = 2; i <= 101; i++) { current = i; notify(); }
  expect(read).toHaveBeenCalledTimes(1);
  finish(1);
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(101));
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish.mock.calls).toEqual([[101]]);
});

it('reports a failed latest read and can publish a later successful generation', async () => {
  const read = vi.fn(async () => 2).mockRejectedValueOnce(new Error('unavailable'));
  const publish = vi.fn();
  const failed = vi.fn();
  const notify = latestProjection(read, publish, failed);
  notify();
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect(publish).not.toHaveBeenCalled();
  notify();
  await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(2));
  expect(read).toHaveBeenCalledTimes(2);
});
