import {
  TAILAGENT_EVENTS_ROUTE,
  TAILAGENT_RPC_ROUTE,
  type TailAgentEvent,
  type TailAgentRpcAction,
  type TailAgentRpcEnvelope,
  type TailAgentRpcMap,
} from '../shared/api.ts';

export type ConnectionStatus = 'connecting' | 'live' | 'reconnecting';

export class TailAgentClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, status?: number, details?: Record<string, unknown>) {
    super(message);
    this.name = 'TailAgentClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (details !== undefined) this.details = details;
  }
}

function resolveApiUrl(relativeRoute: string): URL {
  return new URL(relativeRoute, document.baseURI);
}

export async function rpcCall<A extends TailAgentRpcAction>(
  action: A,
  payload: TailAgentRpcMap[A]['input'],
  signal?: AbortSignal,
): Promise<TailAgentRpcMap[A]['output']> {
  const response = await fetch(resolveApiUrl(TAILAGENT_RPC_ROUTE), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, payload }),
    ...(signal !== undefined ? { signal } : {}),
  });

  let envelope: TailAgentRpcEnvelope<TailAgentRpcMap[A]['output']> | null = null;
  try {
    envelope = (await response.json()) as TailAgentRpcEnvelope<TailAgentRpcMap[A]['output']>;
  } catch {
    throw new TailAgentClientError('TRANSPORT_ERROR', `HTTP ${response.status}`, response.status);
  }

  if (!envelope || typeof envelope !== 'object') {
    throw new TailAgentClientError('INVALID_RESPONSE', `Malformed response (HTTP ${response.status})`, response.status);
  }
  if (!envelope.ok) {
    throw new TailAgentClientError(
      envelope.error.code,
      envelope.error.message,
      response.status,
      envelope.error.details,
    );
  }
  return envelope.data;
}

const BACKOFF_MS = [500, 1000, 2000, 5000] as const;

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Streams SSE frames via `fetch()` instead of `EventSource` so it works over
 * both `dsh web` HTTP origins and `dsh desktop`'s custom `dsh-app://` carrier.
 */
export async function runEventStream(options: {
  readonly signal: AbortSignal;
  readonly onEvent: (event: TailAgentEvent) => void;
  readonly onStatus: (status: ConnectionStatus) => void;
  readonly onReconnect: () => void;
}): Promise<void> {
  let attempt = 0;
  let everConnected = false;

  while (!options.signal.aborted) {
    options.onStatus(everConnected ? 'reconnecting' : 'connecting');
    try {
      const response = await fetch(resolveApiUrl(TAILAGENT_EVENTS_ROUTE), {
        method: 'GET',
        headers: { accept: 'text/event-stream' },
        cache: 'no-store',
        signal: options.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`SSE HTTP ${response.status}`);
      }

      const wasReconnect = everConnected;
      everConnected = true;
      attempt = 0;
      options.onStatus('live');
      if (wasReconnect) {
        options.onReconnect();
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!options.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');

          for (const rawLine of rawBlock.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line.startsWith('data:')) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText) continue;
            try {
              const event = JSON.parse(jsonText) as TailAgentEvent;
              options.onEvent(event);
            } catch {
              // Ignore malformed SSE event frame without tearing down the stream.
            }
          }
        }
      }
    } catch {
      if (options.signal.aborted) return;
    }

    if (options.signal.aborted) return;
    options.onStatus('reconnecting');
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 5000;
    attempt += 1;
    await waitWithSignal(delay, options.signal);
  }
}
