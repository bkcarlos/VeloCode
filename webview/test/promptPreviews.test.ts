import { afterEach, expect, it, vi } from 'vitest';
import { usePromptPreviews, yieldToPromptPaint } from '../src/utils/promptPreviews';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shows the original prompt immediately, then removes only the confirmed preview', () => {
  const previews = usePromptPreviews();
  const text = '  @src/index.ts\n    test';
  const first = previews.begin(false, text, { extraFiles: ['src/index.ts'] });
  expect(previews.prompt.value).toMatchObject({ content: text, attachedContextLabel: ['@src/index.ts'] });
  previews.acknowledge(text);
  expect(previews.prompt.value).toBeNull();
  expect(previews.isPending(first)).toBe(false);
  const second = previews.begin(false, text, {});
  previews.finish(first);
  expect(previews.prompt.value).toBe(second);
});

it('keeps identical follow-ups distinct across queue updates and RPC completion', () => {
  const previews = usePromptPreviews();
  const first = previews.begin(true, 'again', {});
  const second = previews.begin(true, 'again', {});
  expect(previews.prompt.value).toBeNull();
  const items = ['a', 'b'].map(id => ({ id, text: 'again', createdAt: 1 }));
  previews.queueUpdated(items, [...items].reverse());
  expect(previews.followUps.value).toEqual([first, second]);
  previews.queueUpdated(items, [...items, { ...items[0], id: 'c' }]);
  previews.finish(first);
  expect(previews.followUps.value).toEqual([second]);
  previews.clear();
  expect(previews.followUps.value).toEqual([]);
  expect(previews.isPending(second)).toBe(false);
});

it('yields past the pre-paint callback and still resolves if the Webview stops drawing', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('document', { hidden: false });
  const frame = vi.fn<(callback: FrameRequestCallback) => number>().mockReturnValue(7);
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', frame);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  const post = vi.fn();
  const visible = yieldToPromptPaint().then(post);
  frame.mock.calls[0][0](0);
  await Promise.resolve();
  expect(post).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  await visible;
  expect(post).toHaveBeenCalledOnce();
  const hidden = yieldToPromptPaint();
  await vi.advanceTimersByTimeAsync(100);
  await hidden;
  expect(cancel).toHaveBeenCalledWith(7);
});
