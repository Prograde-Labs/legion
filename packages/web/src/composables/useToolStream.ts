import { ref, onUnmounted, type Ref } from 'vue';
import { useWebSocket } from './useWebSocket.js';
import { useAuth } from './useAuth.js';
import { router } from '../router/index.js';
import type { StreamChunk } from '@legion-collective/types';

export interface UseToolStreamOptions<TChunk extends StreamChunk> {
  onChunk?: (chunk: TChunk) => void;
  cancelOnUnmount?: boolean;
  retainChunks?: boolean;
  /** Keep reading the startup response after abort so the server watch can be cancelled by ID. */
  releaseOnAbort?: boolean;
}

export interface UseToolStreamReturn<TChunk extends StreamChunk> {
  start(signal?: AbortSignal): Promise<void>;
  cancel(): Promise<void>;
  detach(): void;
  chunks: Ref<TChunk[]>;
  done: Ref<boolean>;
  error: Ref<string | null>;
  active: Ref<boolean>;
  cancelling: Ref<boolean>;
  conversationId: Ref<string | null>;
  result: Ref<unknown>;
}

class CancelHttpError extends Error {
  constructor(readonly status: number) {
    super(`Cancel failed: ${status}`);
  }
}

/**
 * Vue composable for streaming a tool call over WebSocket.
 *
 * Usage:
 * ```ts
 * const stream = useToolStream('watch_conversations', {});
 * watch(ws.getConnectionId, async (id) => {
 *   if (id) await stream.start();
 * });
 * ```
 */
export function useToolStream<TChunk extends StreamChunk = StreamChunk>(
  toolName: string,
  getArgs: () => unknown = () => ({}),
  options: UseToolStreamOptions<TChunk> = {},
): UseToolStreamReturn<TChunk> {
  const ws = useWebSocket();
  const { getToken, logout } = useAuth();

  const chunks = ref<TChunk[]>([]) as Ref<TChunk[]>;
  const done = ref(false);
  const error = ref<string | null>(null);
  const active = ref(false);
  const cancelling = ref(false);
  const conversationId = ref<string | null>(null);
  const result = ref<unknown>(null);

  let activeStreamId: string | null = null;
  let unregister: (() => void) | null = null;
  let streamCompletion: Promise<void> | null = null;
  let resolveStreamCompletion: (() => void) | null = null;
  let generation = 0;
  let terminalGeneration: number | null = null;
  let cancelRequest: Promise<void> | null = null;
  let removeAbortListener: (() => void) | null = null;

  async function release(streamId: string, connectionId: string): Promise<void> {
    if (ws.getConnectionId() !== connectionId) return;
    ws.ignoreStream(streamId);
    for (let attempt = 0; attempt < 3 && ws.getConnectionId() === connectionId; attempt++) {
      try {
        // A tool-level denial is final. Retry only transport or temporary HTTP failures.
        await requestCancel(streamId, AbortSignal.timeout(3_000));
        return;
      } catch (error) {
        if (error instanceof CancelHttpError && error.status < 500 && error.status !== 429) return;
        if (attempt < 2) await new Promise<void>((done) => setTimeout(done, 125 * (attempt + 1)));
      }
    }
  }

  async function start(signal?: AbortSignal): Promise<void> {
    // Cancel any in-flight stream before starting a new one. A denied cancel
    // (e.g. cancel_stream missing from the caller's grant) must not block the
    // new stream: log/ignore and proceed — the stale handler is generation-
    // guarded so it cannot deliver chunks into the new stream.
    if (activeStreamId) {
      try {
        await cancel();
      } catch (err) {
        console.warn('Tool stream cancel failed; starting the next stream anyway', err);
      }
    }
    signal?.throwIfAborted();

    done.value = false;
    error.value = null;
    chunks.value = [];
    conversationId.value = null;
    result.value = null;

    const cid = ws.getConnectionId();
    if (!cid) {
      error.value = 'Not connected — connectionId unavailable';
      return;
    }

    const token = getToken();
    if (!token) {
      error.value = 'Not authenticated';
      return;
    }

    let res: Response;
    try {
      res = await fetch('/api/execute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Stream-Connection': cid,
        },
        body: JSON.stringify({ tool: toolName, args: getArgs() }),
        ...(signal && !options.releaseOnAbort ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      error.value = `Network error: ${String(err)}`;
      return;
    }
    if (!options.releaseOnAbort || !res.ok) signal?.throwIfAborted();

    if (res.status === 401) {
      // Match useLegionApi.execute: an expired/invalid session must clear the
      // token and leave the app, not leave a stale shell showing stream errors.
      logout();
      void router.push('/login');
      error.value = 'Unauthorized';
      return;
    }
    if (!res.ok) {
      error.value = `Execute failed: ${res.status}`;
      return;
    }

    const body = (await res.json()) as { streamId: string; conversationId: string };
    if (options.releaseOnAbort && signal?.aborted) {
      void release(body.streamId, cid);
      return;
    }
    signal?.throwIfAborted();
    const streamGeneration = ++generation;
    terminalGeneration = null;
    activeStreamId = body.streamId;
    conversationId.value = body.conversationId ?? null;
    streamCompletion = new Promise<void>((resolve) => {
      resolveStreamCompletion = resolve;
    });

    active.value = true;
    if (options.releaseOnAbort && signal) {
      const abort = (): void => {
        void release(body.streamId, cid);
        cleanup(streamGeneration);
      };
      signal.addEventListener('abort', abort, { once: true });
      removeAbortListener = () => signal.removeEventListener('abort', abort);
    }
    const unsubscribe = ws.onStreamChunk(activeStreamId, (chunk: StreamChunk) => {
      if (streamGeneration !== generation || activeStreamId !== body.streamId) return;
      if (chunk.type === 'stream:done') {
        terminalGeneration = streamGeneration;
        done.value = true;
        result.value = (chunk as { result?: unknown }).result;
        cleanup(streamGeneration);
        return;
      }
      if (chunk.type === 'stream:error') {
        terminalGeneration = streamGeneration;
        error.value = (chunk as { type: string; error: string }).error;
        cleanup(streamGeneration);
        return;
      }
      const typed = chunk as TChunk;
      if (options.retainChunks !== false) chunks.value.push(typed);
      options.onChunk?.(typed);
    });
    if (streamGeneration === generation && activeStreamId === body.streamId)
      unregister = unsubscribe;
    else unsubscribe();
  }

  function cleanup(streamGeneration: number): void {
    if (streamGeneration !== generation) return;
    unregister?.();
    unregister = null;
    removeAbortListener?.();
    removeAbortListener = null;
    activeStreamId = null;
    active.value = false;
    cancelling.value = false;
    resolveStreamCompletion?.();
    resolveStreamCompletion = null;
    streamCompletion = null;
  }

  async function requestCancel(
    sid: string,
    signal?: AbortSignal,
  ): Promise<{ status?: string; error?: string } | undefined> {
    const token = getToken();
    if (!token) throw new Error('Cancel failed: Not authenticated');
    const response = await fetch('/api/execute?stream=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: 'cancel_stream', args: { streamId: sid } }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new CancelHttpError(response.status);
    const payload = (await response.json()) as {
      result?: { status?: string; error?: string };
    };
    return payload.result;
  }

  async function cancel(): Promise<void> {
    if (cancelRequest) return cancelRequest;
    const sid = activeStreamId;
    if (!sid) return;
    const completion = streamCompletion;
    const streamGeneration = generation;
    cancelling.value = true;

    const request = (async () => {
      try {
        const cancelResult = await requestCancel(sid);
        if (cancelResult?.status !== 'success') {
          if (
            cancelResult?.error === 'Stream not found or already complete' &&
            terminalGeneration === streamGeneration
          ) {
            return;
          }
          throw new Error(`Cancel failed: ${cancelResult?.error ?? 'Unknown error'}`);
        }
        await completion;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : `Cancel failed: ${String(cause)}`;
        if (streamGeneration === generation && activeStreamId === sid) {
          error.value = message;
          cancelling.value = false;
        }
        throw cause instanceof Error ? cause : new Error(message);
      }
    })();
    cancelRequest = request;
    try {
      await request;
    } finally {
      if (cancelRequest === request) cancelRequest = null;
    }
  }

  onUnmounted(() => {
    if (options.cancelOnUnmount !== false) void cancel().catch(() => undefined);
  });

  return {
    start,
    cancel,
    detach: () => {
      if (activeStreamId) ws.ignoreStream(activeStreamId);
      cancelRequest = null;
      cleanup(generation);
    },
    chunks,
    done,
    error,
    active,
    cancelling,
    conversationId,
    result,
  };
}
