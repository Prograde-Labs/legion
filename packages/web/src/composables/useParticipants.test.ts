import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { BaseParticipant } from '@legion-collective/types';
import { useParticipants } from './useParticipants.js';

const PARTICIPANTS: BaseParticipant[] = [
  { id: 'agent-a', name: 'Agent A', type: 'agent', tools: {} },
  { id: 'operator', name: 'Operator', type: 'user', tools: {} },
];

describe('useParticipants', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    localStorage.setItem('legion-token', 'tok');
    localStorage.setItem('legion-expires-at', String(Math.floor(Date.now() / 1000) + 3600));
    useParticipants().__resetForTests();
  });

  it('loads participants via list_participants', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ result: { status: 'success', data: PARTICIPANTS } }), {
          status: 200,
        }),
      ),
    );
    const store = useParticipants();
    await store.load();
    expect(store.participants.value.length).toBe(2);
    expect(store.loading.value).toBe(false);
  });

  it('byId finds and misses correctly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ result: { status: 'success', data: PARTICIPANTS } }), {
          status: 200,
        }),
      ),
    );
    const store = useParticipants();
    await store.load();
    expect(store.byId('agent-a')?.name).toBe('Agent A');
    expect(store.byId('operator')?.type).toBe('user');
    expect(store.byId('nobody')).toBeUndefined();
  });

  it('shares module state across useParticipants() calls', () => {
    useParticipants().__setParticipantsForTests(PARTICIPANTS);
    const second = useParticipants();
    expect(second.participants.value.map((p) => p.id)).toEqual(['agent-a', 'operator']);
    expect(second.byId('operator')?.name).toBe('Operator');
    expect(second.loading.value).toBe(false);
  });

  it('reset clears participants', () => {
    const store = useParticipants();
    store.__setParticipantsForTests(PARTICIPANTS);
    expect(store.participants.value).toHaveLength(2);
    store.reset();
    expect(store.participants.value).toHaveLength(0);
    expect(store.loading.value).toBe(false);
  });

  it('discards a load that resolves after reset', async () => {
    let resolveResponse!: (value: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
      ),
    );
    const store = useParticipants();
    const pending = store.load();
    expect(store.loading.value).toBe(true);
    store.reset();
    resolveResponse(
      new Response(JSON.stringify({ result: { status: 'success', data: PARTICIPANTS } }), {
        status: 200,
      }),
    );
    await pending;
    expect(store.participants.value).toHaveLength(0);
    expect(store.loading.value).toBe(false);
  });

  it('passes status and group filters to list_participants', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ result: { status: 'success', data: PARTICIPANTS } }), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await useParticipants().load({ status: 'all', groups: ['eng'] });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.args).toEqual({ status: 'all', groups: ['eng'] });
  });

  it('keeps the latest filter results when an earlier request finishes last', async () => {
    let resolveFirstResponse!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirstResponse = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockReturnValueOnce(firstResponse)
        .mockResolvedValueOnce(Response.json({ result: { status: 'success', data: [] } })),
    );
    const store = useParticipants();
    const firstLoad = store.load({ groups: ['eng'] });
    await store.load({ groups: ['engineering'] });
    resolveFirstResponse(Response.json({ result: { status: 'success', data: PARTICIPANTS } }));
    await firstLoad;
    expect(store.participants.value).toEqual([]);
    expect(store.loading.value).toBe(false);
  });
});
