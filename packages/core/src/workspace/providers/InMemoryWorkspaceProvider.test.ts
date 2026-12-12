import type { WorkspaceDefinition, WorkspaceInstance } from '@legion-collective/types';
import { InMemoryWorkspaceProvider } from './InMemoryWorkspaceProvider.js';

const definition: WorkspaceDefinition = {
  id: 'sandbox',
  name: 'Sandbox',
  lifecycle: 'ephemeral',
  spec: {},
  providers: { memory: {} },
  defaultProvider: 'memory',
};

const instance = (id: string): WorkspaceInstance => ({
  id,
  definitionId: 'sandbox',
  provider: 'memory',
  state: 'stopped',
  creatorId: 'alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  providerState: { memoryId: 'm-1' },
});

describe('InMemoryWorkspaceProvider', () => {
  it('advertises exec-only capabilities that match the session', async () => {
    const provider = new InMemoryWorkspaceProvider('memory');
    expect(provider.capabilities).toEqual({
      static: false,
      create: true,
      destroy: true,
      start: true,
      stop: true,
      fs: true,
      exec: true,
      interactive: false,
      tty: false,
    });
    const ref = await provider.create!(definition, { creatorId: 'alice' });
    const record = instance('ws-caps');
    record.providerState = ref.providerState;
    const session = await provider.open(record);
    expect(session.capabilities).toEqual({
      fs: true,
      exec: true,
      interactive: false,
      tty: false,
    });
  });

  it('creates a provider state handle', async () => {
    const provider = new InMemoryWorkspaceProvider('memory');
    const ref = await provider.create!(definition, { creatorId: 'alice' });
    expect(ref.state).toBe('stopped');
    expect(typeof ref.providerState?.memoryId).toBe('string');
  });

  it('starts, opens, and stops a session', async () => {
    const provider = new InMemoryWorkspaceProvider('memory');
    const ref = await provider.create!(definition, { creatorId: 'alice' });
    const record = instance('ws-1');
    record.providerState = ref.providerState;
    await provider.start!(record);
    const session = await provider.open(record);
    expect(session.capabilities.exec).toBe(true);
    await session.fs.write('note.txt', 'hi');
    expect((await session.fs.read('note.txt')).data.toString()).toBe('hi');
    await provider.stop!(record);
    await provider.destroy!(record);
  });
});
