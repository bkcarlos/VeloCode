import { createParser } from 'eventsource-parser';

type Item = Record<string, unknown>;
const toolNamespace = 'velocode';

// Allow only the stateless subset of Responses supported by ChatGPT plan usage.
// Pi normally adds max_output_tokens and emits ungrouped function tools.
export function planPayload(payload: unknown) {
  const { model, input, tools, reasoning, include } = payload as {
    model: string; input: Item[]; tools?: Item[]; reasoning?: unknown; include?: unknown;
  };
  if (!model || !Array.isArray(input)) throw new Error('Select a ChatGPT model before sending a request.');
  return {
    model, store: false, stream: true, reasoning, include,
    input: input.map(item => {
      if (item.role === 'system') return { ...item, role: 'developer' };
      if (item.type === 'function_call') return { ...item, namespace: toolNamespace };
      return item;
    }),
    tools: tools?.length ? [{
      type: 'namespace', name: toolNamespace, description: 'Local tools provided by VeloCode', tools,
    }] : undefined,
  };
}

interface PlanError {
  code?: string;
  message?: string;
  param?: string;
}

function planError(error: PlanError, requestId?: string): string {
  const messages: Record<string, string> = {
    subscription_sharing_usage_limit_exceeded: 'ChatGPT usage limit reached. Manage usage at https://chatgpt.com/settings/usage',
    subscription_sharing_user_not_eligible: 'This account or workspace is not eligible for ChatGPT plan usage.',
    subscription_sharing_usage_unavailable: 'ChatGPT usage is temporarily unavailable. Try again later.',
    subscription_sharing_user_unavailable: 'ChatGPT account information is temporarily unavailable. Try again later.',
    subscription_sharing_invalid_user: 'Could not verify this account. Check your ChatGPT authorization.',
    subscription_sharing_unsupported_capability: 'This model or feature is unavailable for ChatGPT plan usage.',
  };
  const reason = messages[error.code ?? ''] || error.message || 'ChatGPT request failed.';
  return [reason, error.code, error.param, requestId].filter(Boolean).join(' · ');
}

export function admissionError(text: string, status: number, requestId?: string): string {
  let failure: PlanError = {};
  try {
    const body = JSON.parse(text);
    failure = body?.error && typeof body.error === 'object' ? body.error : { message: body?.detail };
  } catch { /* Avoid forwarding arbitrary HTML error pages. */ }
  return planError({ ...failure, message: failure.message || `ChatGPT request failed (HTTP ${status}).` }, requestId);
}

// Pi accepts clean EOF without a completion event. A plan limit can arrive after the first text delta.
export function checkedPlanResponse(response: Response): Response {
  if (!response.ok || !response.body) return response;
  const requestId = response.headers.get('x-request-id') ?? undefined;
  const decoder = new TextDecoder();
  let completed = false;
  const parser = createParser({
    onEvent({ data }) {
      if (data === '[DONE]') {
        if (!completed) throw new Error('ChatGPT stream ended before response.completed.');
        return;
      }
      const event = JSON.parse(data);
      if (event.type === 'response.completed') completed = true;
      if (event.type === 'response.incomplete') {
        throw new Error(`ChatGPT response incomplete (${event.response?.incomplete_details?.reason || 'unknown'}).`);
      }
      if (event.type === 'response.failed' || event.type === 'error') {
        throw new Error(planError(event.response?.error ?? event.error ?? event, requestId));
      }
    },
  });
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      parser.feed(decoder.decode(chunk, { stream: true }));
      controller.enqueue(chunk);
    },
    flush() {
      parser.feed(decoder.decode());
      if (!completed) throw new Error('ChatGPT stream ended before response.completed.');
    },
  }));
  return new Response(body, { status: response.status, headers: response.headers });
}
