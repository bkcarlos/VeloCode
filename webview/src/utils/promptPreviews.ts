import { computed, shallowRef } from 'vue';
import type { AttachedContext, ChatMessage, ImageAttachment, QueuedMessage } from '@shared/types';

/** Post from a task after the frame, not from the pre-paint rAF callback itself. */
export function yieldToPromptPaint(): Promise<void> {
  if (document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    // A Webview can be hidden between Enter and the next frame.
    const fallback = window.setTimeout(() => {
      cancelAnimationFrame(frame);
      resolve();
    }, 64);
    const frame = requestAnimationFrame(() => {
      window.clearTimeout(fallback);
      window.setTimeout(resolve, 0);
    });
  });
}

export function usePromptPreviews() {
  let sequence = 0;
  const pending = shallowRef<ChatMessage[]>([]);
  const prompt = shallowRef<ChatMessage | null>(null);
  const followUps = computed(() => pending.value.filter(item => item !== prompt.value));

  function begin(queued: boolean, text: string, context: AttachedContext, images?: ImageAttachment[]) {
    const message: ChatMessage = {
      id: `pending_${++sequence}`, role: 'user', content: text, createdAt: Date.now(),
      attachedImages: images,
      attachedContextLabel: context.extraFiles?.map(file => `@${file}`),
    };
    if (!queued) prompt.value = message;
    pending.value = [...pending.value, message];
    return message;
  }

  function finish(message: ChatMessage) {
    if (prompt.value === message) prompt.value = null;
    pending.value = pending.value.filter(item => item !== message);
  }

  // Host events precede the RPC response. Only consume one preview per new item,
  // even when the same prompt has been submitted several times.
  function acknowledge(text: string) {
    const message = pending.value.find(item => item.content === text);
    if (message) finish(message);
  }

  function queueUpdated(previous: QueuedMessage[], next: QueuedMessage[]) {
    if (!pending.value.length) return;
    const known = new Set(previous.map(item => item.id));
    for (const item of next) if (!known.has(item.id)) acknowledge(item.text);
  }

  function clear() {
    prompt.value = null;
    pending.value = [];
  }

  return { prompt, followUps, begin, finish, acknowledge, queueUpdated, clear,
    isPending: (message: ChatMessage) => pending.value.includes(message) };
}
