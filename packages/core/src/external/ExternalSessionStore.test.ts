import { MemoryStorage } from '../storage/MemoryStorage.js';
import { ExternalSessionStore } from './ExternalSessionStore.js';

describe('ExternalSessionStore', () => {
  it('persists, loads, and deletes a session mapping keyed by participant and conversation', async () => {
    const store = new ExternalSessionStore(new MemoryStorage());
    await store.save('ext-1', 'conv-1', {
      adapter: 'opencode',
      sessionId: 'ses_1',
      lastInboundMessageId: 'msg-1',
    });
    expect(await store.get('ext-1', 'conv-1')).toMatchObject({
      adapter: 'opencode',
      sessionId: 'ses_1',
      lastInboundMessageId: 'msg-1',
    });
    expect(await store.get('ext-2', 'conv-1')).toBeNull();
    await store.delete('ext-1', 'conv-1');
    expect(await store.get('ext-1', 'conv-1')).toBeNull();
  });
});
