import type { StreamChunk } from '@legion-collective/types';
import { AsyncQueue } from '../streaming/AsyncQueue.js';
import type { StreamingTool, ToolContext } from './Tool.js';
import {
  isRestricted,
  parseGroups,
  parseStatusFilter,
  visibleIds,
} from '../collective/directory.js';

export const watchParticipantsTool: StreamingTool = {
  name: 'watch_participants',
  description:
    'Stream real-time participant:active and participant:retired events for visible participants.',
  parameters: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['active', 'retired', 'all'],
        description: "Status filter for active events (default 'active').",
      },
      groups: {
        type: 'array',
        items: { type: 'string' },
        description: 'Only participants tagged with at least one of these groups (OR).',
      },
    },
    required: [],
  },
  async *stream(args: unknown, context: ToolContext): AsyncGenerator<StreamChunk, void> {
    const raw = (args ?? {}) as { status?: unknown; groups?: unknown };
    const status = parseStatusFilter(raw.status);
    const groupFilter = raw.groups === undefined ? undefined : parseGroups(raw.groups, 'groups');
    const collective = context.collective;
    const viewerId = context.participant.id;

    const matchesGroups = (participantId: string): boolean => {
      if (groupFilter === undefined) return true;
      const participant = collective.get(participantId);
      return (
        participant !== undefined &&
        (participant.groups ?? []).some((group) => groupFilter.includes(group))
      );
    };

    const visibleNow = (participantId: string): boolean =>
      visibleIds(collective, viewerId).has(participantId);

    const wasVisible = (participantId: string): boolean => {
      const viewer = collective.get(viewerId);
      if (!viewer) return participantId === viewerId;
      if (!isRestricted(viewer)) return true;
      if (participantId === viewerId) return true;
      if ((viewer.contacts ?? []).includes(participantId)) return true;
      const participant = collective.get(participantId);
      return (
        participant !== undefined &&
        (viewer.contactGroups ?? []).some((group) => (participant.groups ?? []).includes(group))
      );
    };

    const queue = new AsyncQueue<StreamChunk>();
    const unsubs = [
      context.eventBus.on('participant:active', (data) => {
        const id = data.participantId;
        if (status === 'retired') return;
        if (!visibleNow(id) || !matchesGroups(id)) return;
        queue.push({ type: 'participant:active', data });
      }),
      context.eventBus.on('participant:retired', (data) => {
        const id = data.participantId;
        if (!wasVisible(id) || !matchesGroups(id)) return;
        queue.push({ type: 'participant:retired', data });
      }),
    ];
    try {
      while (true) {
        const chunk = await queue.next(context.signal);
        if (chunk === null) break; // signal aborted
        yield chunk;
      }
    } finally {
      for (const unsub of unsubs) unsub();
    }
  },
};
