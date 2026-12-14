import type { ProcessChunk, StreamChunk } from '@legion-collective/types';
import { AsyncQueue } from '../streaming/AsyncQueue.js';
import type { StreamingTool, ToolContext } from './Tool.js';
import type { ProcessManager } from '../process/ProcessManager.js';
import { sessionFor } from './session.js';

export const watchProcessTool: StreamingTool = {
  name: 'watch_process',
  description:
    'Stream process output and exit events. Tagged processes require access to their workspace.',
  parameters: {
    type: 'object',
    properties: {
      processId: { type: 'string', description: 'ID of the process to watch.' },
      from: {
        type: 'integer',
        minimum: 0,
        description:
          'Replay from this byte offset within the retained log tail, then follow live output.',
      },
    },
    required: ['processId'],
  },
  async *stream(args: unknown, context: ToolContext): AsyncGenerator<StreamChunk, void> {
    const { processId, from } = args as { processId: string; from?: number };
    if (from !== undefined && (!Number.isSafeInteger(from) || from < 0)) {
      throw new Error('Process output offset must be a nonnegative integer');
    }
    const pm = context.processManager as ProcessManager;

    const handle = pm.get(processId);
    if (!handle) {
      throw new Error(`Process not found: ${processId}`);
    }

    if (handle.workspaceId) {
      try {
        await sessionFor(context, handle.workspaceId);
      } catch {
        throw new Error(`Process not found: ${processId}`);
      }
    } else {
      const isOperator = (context.participant as { operator?: boolean }).operator === true;
      if (handle.startedByParticipantId !== context.participant.id && !isOperator) {
        throw new Error(`Not authorized to watch process ${processId}`);
      }
    }
    if (context.signal?.aborted) return;

    const queue = new AsyncQueue<ProcessChunk>();

    const offOutput = pm.subscribe(processId, 'output', (evt: unknown) => {
      const e = evt as { stream: 'stdout' | 'stderr' | 'combined'; data: Buffer; offset: number };
      queue.push({
        type: 'process:output',
        processId,
        stream: e.stream,
        data: e.data.toString('base64'),
        ...(from !== undefined ? { offset: e.offset } : {}),
      });
    });

    const offExited = pm.subscribe(processId, 'exited', (evt: unknown) => {
      const e = evt as { exitCode: number | null; signal?: unknown };
      queue.push({
        type: 'process:exited',
        processId,
        exitCode: e.exitCode ?? null,
        ...(from !== undefined && e.signal != null ? { status: 'killed' } : {}),
      });
    });

    const offError = pm.subscribe(processId, 'error', (evt: unknown) => {
      const e = evt as { error: unknown };
      queue.push({ type: 'process:error', processId, error: String(e.error) });
    });

    try {
      let cursor = from;
      if (from !== undefined) {
        // Subscriptions are in place before the snapshot: queued output can overlap the tail.
        const tail = await pm.readOutput(processId, { bytes: 1024 * 1024 });
        if (context.signal?.aborted) return;
        if (from > tail.totalBytes) throw new Error('Process output offset is beyond the log');
        const offset = Math.max(from, tail.from);
        cursor = tail.totalBytes;
        yield {
          type: 'process:output',
          processId,
          stream: 'combined',
          offset,
          replay: true,
          data: tail.data.subarray(offset - tail.from).toString('base64'),
        };
        if (context.signal?.aborted) return;
        if (handle.status !== 'running' && handle.status !== 'starting') {
          yield {
            type: 'process:exited',
            processId,
            exitCode: handle.exitCode,
            status: handle.status,
          };
          return;
        }
      }
      while (true) {
        let chunk = await queue.next(context.signal);
        if (chunk === null) break; // signal aborted
        if (chunk.type === 'process:output' && chunk.offset !== undefined && cursor !== undefined) {
          const data = Buffer.from(chunk.data, 'base64');
          const end = chunk.offset + data.length;
          if (end <= cursor) continue;
          if (chunk.offset < cursor) {
            chunk = {
              ...chunk,
              offset: cursor,
              data: data.subarray(cursor - chunk.offset).toString('base64'),
            };
          }
          cursor = end;
        }
        yield chunk;
        if (chunk.type === 'process:exited' || chunk.type === 'process:error') break;
      }
    } finally {
      offOutput();
      offExited();
      offError();
    }
  },
};
