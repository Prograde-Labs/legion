import { watchParticipantsTool } from './watch-participants-tool.js';
import { EventBus } from '../events/EventBus.js';
import { MemoryStorage } from '../storage/MemoryStorage.js';
import { Collective } from '../collective/Collective.js';
import type { ToolContext } from './Tool.js';
import type { BaseParticipant, ParticipantConfig, StreamChunk } from '@legion-collective/types';

function user(id: string, extra: Partial<BaseParticipant> = {}): ParticipantConfig {
  return { id, name: id, type: 'user', tools: {}, status: 'active', ...extra } as ParticipantConfig;
}

function fakeCtx(
  eventBus: EventBus,
  collective: Collective,
  participantId: string,
  signal?: AbortSignal,
): ToolContext {
  return {
    participant: collective.getOrThrow(participantId),
    conversationId: '',
    collective,
    eventBus,
    signal,
  } as unknown as ToolContext;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('watch_participants tool', () => {
  it('yields participant:active and participant:retired chunks', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [user('p'), user('u1'), user('u2')]);
    const controller = new AbortController();
    const gen = watchParticipantsTool.stream({}, fakeCtx(bus, collective, 'p', controller.signal));

    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of gen) chunks.push(chunk);
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'u1' });
    await tick();
    bus.emit('participant:retired', { participantId: 'u2' });
    await tick();
    controller.abort();

    await consumer;

    expect(chunks).toContainEqual({ type: 'participant:active', data: { participantId: 'u1' } });
    expect(chunks).toContainEqual({ type: 'participant:retired', data: { participantId: 'u2' } });
  });

  it('drops events for participants outside a restricted viewer contacts', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contacts: ['friend'] }),
      user('friend'),
      user('stranger'),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        {},
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'stranger' });
    await tick();
    bus.emit('participant:active', { participantId: 'friend' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([{ type: 'participant:active', data: { participantId: 'friend' } }]);
  });

  it('emits retirement for a direct contact even with status active', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contacts: ['friend'] }),
      user('friend'),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        { status: 'active' },
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:retired', { participantId: 'friend' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([{ type: 'participant:retired', data: { participantId: 'friend' } }]);
  });

  it('applies the group filter to active and retirement events', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [
      user('viewer', { contactGroups: ['eng'] }),
      user('eng-active', { groups: ['eng'] }),
      user('eng-retired', { groups: ['eng'], status: 'retired' }),
      user('ops-active', { groups: ['ops'] }),
    ]);
    const controller = new AbortController();
    const chunks: StreamChunk[] = [];
    const consumer = (async () => {
      for await (const chunk of watchParticipantsTool.stream(
        { groups: ['eng'] },
        fakeCtx(bus, collective, 'viewer', controller.signal),
      )) {
        chunks.push(chunk);
      }
    })();

    await tick();
    bus.emit('participant:active', { participantId: 'ops-active' });
    await tick();
    bus.emit('participant:active', { participantId: 'eng-active' });
    await tick();
    bus.emit('participant:retired', { participantId: 'eng-retired' });
    await tick();
    controller.abort();
    await consumer;

    expect(chunks).toEqual([
      { type: 'participant:active', data: { participantId: 'eng-active' } },
      { type: 'participant:retired', data: { participantId: 'eng-retired' } },
    ]);
  });

  it('terminates cleanly when signal is aborted immediately', async () => {
    const bus = new EventBus();
    const collective = new Collective(new MemoryStorage(), [user('p')]);
    const controller = new AbortController();
    controller.abort();
    const chunks: StreamChunk[] = [];
    for await (const chunk of watchParticipantsTool.stream(
      {},
      fakeCtx(bus, collective, 'p', controller.signal),
    )) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(0);
  });
});
