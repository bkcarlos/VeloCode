import { toRaw } from 'vue';
import type {
  ExtensionEventMessage,
  ExtensionToWebviewMessage,
  RpcMethod,
  RpcMethodMap,
  RpcRequestMessage,
} from '@shared/protocol';
import { t } from '../i18n';

interface VsCodeWebviewApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

const vscodeApi: VsCodeWebviewApi =
  typeof acquireVsCodeApi === 'function'
    ? acquireVsCodeApi()
    : {
        postMessage: (msg) => console.debug('[MockVSCode] postMessage', msg),
        getState: () => null,
        setState: () => {},
      };

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

const pending = new Map<string, PendingCall>();
const listeners = new Set<(event: ExtensionEventMessage) => void>();
let seq = 0;

window.addEventListener('message', (evt: MessageEvent<ExtensionToWebviewMessage>) => {
  const msg = evt.data;
  if (!msg || typeof msg !== 'object') {
    return;
  }

  if (msg.kind === 'rpc:response') {
    const entry = pending.get(msg.id);
    if (!entry) {
      return;
    }
    pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      entry.reject(new Error(msg.error || 'RPC request failed'));
    }
    return;
  }

  for (const listener of listeners) {
    listener(msg);
  }
});

// A shallow copy (e.g. [...images.value]) can still contain Vue proxies,
// which MessagePort cannot clone. Walk RPC records without serializing image data.
function toPlainRpcData(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  const raw = toRaw(value);
  if (Array.isArray(raw)) return raw.map(toPlainRpcData);
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return raw;
  return Object.fromEntries(
    Object.entries(raw).map(([key, item]) => [key, toPlainRpcData(item)]),
  );
}

export function rpc<M extends RpcMethod>(
  method: M,
  params?: RpcMethodMap[M]['params'],
  timeoutMs = 35000,
): Promise<RpcMethodMap[M]['result']> {
  const id = `req_${++seq}_${Date.now()}`;
  const message: RpcRequestMessage<M> = {
    kind: 'rpc:request',
    id,
    method,
    params: params as RpcMethodMap[M]['params'],
  };

  return new Promise<RpcMethodMap[M]['result']>((resolve, reject) => {
    const timer =
      timeoutMs > 0
        ? window.setTimeout(() => {
            if (pending.has(id)) {
              pending.delete(id);
              reject(
                new Error(
                  t('common.requestTimeout', {
                    sec: Math.round(timeoutMs / 1000),
                    method,
                  }),
                ),
              );
            }
          }, timeoutMs)
        : null;

    pending.set(id, {
      resolve: (val) => {
        if (timer !== null) window.clearTimeout(timer);
        resolve(val as RpcMethodMap[M]['result']);
      },
      reject: (err) => {
        if (timer !== null) window.clearTimeout(timer);
        reject(err);
      },
    });
    try {
      vscodeApi.postMessage(toPlainRpcData(message));
    } catch (error) {
      const entry = pending.get(id);
      pending.delete(id);
      entry?.reject(error);
    }
  });
}

export function onExtensionEvent(handler: (event: ExtensionEventMessage) => void): () => void {
  listeners.add(handler);
  return () => listeners.delete(handler);
}
