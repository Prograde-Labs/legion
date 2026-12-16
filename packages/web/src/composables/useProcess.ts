import { computed, ref, nextTick, onMounted, onUnmounted, watch } from 'vue';
import type { Ref } from 'vue';
import { useLegionApi } from './useLegionApi.js';
import { useToolStream } from './useToolStream.js';
import { useWebSocket } from './useWebSocket.js';
import type { ProcessChunk, ProcessHandle } from '@legion-collective/types';

export function useProcess(processId: string, workspaceId?: string) {
  const { execute } = useLegionApi();
  const ws = useWebSocket();

  const handle: Ref<ProcessHandle | null> = ref(null);
  const chunks: Ref<string[]> = ref([]);
  type TerminalWriter = (bytes: Uint8Array, replay: boolean) => void;
  const terminalBacklog: { bytes: Uint8Array; replay: boolean }[] = [];
  let writeTerminal: TerminalWriter | undefined;
  const error: Ref<string | null> = ref(null);
  const truncated = ref(false);
  const connected = computed(() => Boolean(ws.getConnectionId()));
  let cursor = 0;
  let decoder = new TextDecoder();
  let loaded = false;
  let follow = false;
  let disposed = false;
  let starting = false;
  let replayNeeded = false;
  let streamConnection: string | null = null;

  function subscribeTerminal(write: TerminalWriter): () => void {
    writeTerminal = write;
    for (const chunk of terminalBacklog) write(chunk.bytes, chunk.replay);
    terminalBacklog.length = 0;
    return () => {
      if (writeTerminal === write) writeTerminal = undefined;
    };
  }

  function appendOutput(data: string, offset = cursor, replay = false): void {
    let bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const end = offset + bytes.length;
    if (end <= cursor) return;
    if (offset > cursor) {
      truncated.value = true;
      decoder = new TextDecoder();
      let start = 0;
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
      bytes = bytes.subarray(start);
    } else if (offset < cursor) {
      bytes = bytes.subarray(cursor - offset);
    }
    cursor = end;
    if (!bytes.length) return;
    if (handle.value?.tty) {
      if (writeTerminal) writeTerminal(bytes, replay);
      else terminalBacklog.push({ bytes, replay });
      return;
    }
    const text = decoder.decode(bytes, { stream: true });
    if (text) chunks.value.push(text);
  }

  function flushOutput(): void {
    const text = decoder.decode();
    if (text) chunks.value.push(text);
  }

  const procStream = useToolStream<ProcessChunk>(
    'watch_process',
    () => ({ processId, from: cursor }),
    {
      retainChunks: false,
      cancelOnUnmount: false,
      onChunk: (chunk) => {
        if (disposed || replayNeeded) return;
        error.value = null;
        if (chunk.type === 'process:output') {
          if (chunk.offset !== undefined && chunk.offset > cursor && !chunk.replay) {
            // The socket may have evicted early frames before its stream handler was registered.
            replayNeeded = true;
            streamConnection = null;
            void nextTick(ensureWatch);
            return;
          }
          appendOutput(chunk.data, chunk.offset, chunk.replay);
        } else if (chunk.type === 'process:exited') {
          follow = false;
          flushOutput();
          if (handle.value) {
            handle.value = {
              ...handle.value,
              status: chunk.status ?? 'exited',
              exitCode: chunk.exitCode,
              exitedAt: handle.value.exitedAt ?? new Date().toISOString(),
            };
          }
        } else if (chunk.type === 'process:error') {
          error.value = chunk.error;
        }
      },
    },
  );

  function cancelWatch(): void {
    const cancellation = procStream.cancel();
    procStream.detach();
    void cancellation.catch(() => undefined);
  }

  async function ensureWatch(): Promise<void> {
    const id = ws.getConnectionId();
    if (!loaded || !follow || disposed || !id || starting || id === streamConnection) return;
    streamConnection = id;
    starting = true;
    try {
      if (replayNeeded) cancelWatch();
      if (disposed || id !== ws.getConnectionId()) return;
      replayNeeded = false;
      await procStream.start();
    } catch (e) {
      if (!disposed) error.value = e instanceof Error ? e.message : String(e);
    } finally {
      starting = false;
      if (disposed) cancelWatch();
      else if (replayNeeded || streamConnection !== ws.getConnectionId()) void ensureWatch();
    }
  }

  watch(() => ws.getConnectionId(), ensureWatch);

  // The transport reports stream failures on the stream object; surface them
  // alongside local execute failures so the view can show one error. A restart
  // (active flips true) clears a stale error.
  watch(procStream.error, (value) => {
    if (value) error.value = value;
  });
  watch(procStream.active, (active) => {
    if (active) error.value = null;
  });

  onMounted(async () => {
    try {
      const process = await execute<ProcessHandle>('get_process', { id: processId });
      if (disposed) return;
      if (workspaceId && (process.workspaceId ?? 'collective-local') !== workspaceId) {
        error.value = 'This process does not belong to the selected workspace.';
        return;
      }
      handle.value = process;
      follow = process.status === 'running' || process.status === 'starting';
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
      return;
    }

    try {
      const tail = await execute<{ data: string; from: number }>('read_process_output', {
        id: processId,
        bytes: 1024 * 1024,
        decode: 'base64',
      });
      if (!disposed) appendOutput(tail.data, tail.from, true);
    } catch (e) {
      // A live watch can still supply the history if the snapshot read failed.
      if (!disposed && !follow) error.value = e instanceof Error ? e.message : String(e);
    }
    if (disposed) return;
    loaded = true;
    if (follow) void ensureWatch();
    else flushOutput();
  });

  onUnmounted(() => {
    disposed = true;
    if (!starting) cancelWatch();
  });

  async function stop(): Promise<void> {
    const result = await execute<ProcessHandle>('stop_process', { id: processId });
    handle.value = result;
  }

  async function send(data: string): Promise<void> {
    await execute('write_process_input', { id: processId, data });
  }

  async function resize(cols: number, rows: number): Promise<void> {
    await execute('write_process_input', { id: processId, resize: { cols, rows } });
  }

  async function del(): Promise<void> {
    await execute('delete_process', { id: processId });
  }

  return {
    handle,
    chunks,
    subscribeTerminal,
    truncated,
    connected,
    error,
    stop,
    send,
    resize,
    del,
  };
}
