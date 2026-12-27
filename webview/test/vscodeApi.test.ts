import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function setupBridge(postMessage: (message: unknown) => void) {
  const events = new EventTarget();
  const clearTimer = vi.fn(clearTimeout);
  vi.stubGlobal('window', {
    addEventListener: events.addEventListener.bind(events),
    setTimeout,
    clearTimeout: clearTimer,
  });
  vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage }));
  const { rpc } = await import('../src/bridge/vscodeApi');
  return { rpc, events, clearTimer };
}

it('sends images from the reactive composer through a MessagePort', async () => {
  const { port1, port2 } = new MessageChannel();
  try {
    const image = { id: 'img', mimeType: 'image/png', data: 'aW1hZ2U=', width: 10 };
    const images = ref([image]);
    const result = { started: true, turnId: 'turn' };
    const { rpc, events } = await setupBridge((message) => {
      port1.postMessage(message);
      const request = receiveMessageOnPort(port2)!.message;
      expect(request).toMatchObject({
        kind: 'rpc:request',
        method: 'chat:send',
        params: { text: 'check this', images: [image] },
      });
      events.dispatchEvent(new MessageEvent('message', {
        data: { kind: 'rpc:response', id: request.id, ok: true, data: result },
      }));
    });
    const response = rpc('chat:send', { text: 'check this', images: [...images.value] });
    await expect(response).resolves.toEqual(result);
  } finally {
    port1.close();
    port2.close();
  }
});

it('clears the timeout and rejects immediately if posting fails', async () => {
  const failure = new Error('post failed');
  const { rpc, clearTimer } = await setupBridge(() => { throw failure; });
  await expect(rpc('bootstrap')).rejects.toBe(failure);
  expect(clearTimer).toHaveBeenCalledOnce();
});
