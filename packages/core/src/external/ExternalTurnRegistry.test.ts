import type { ToolContext } from '../tools/Tool.js';
import { ExternalTurnRegistry } from './ExternalTurnRegistry.js';

describe('ExternalTurnRegistry', () => {
  it('closes by aborting active turns and rejecting new turns', () => {
    const registry = new ExternalTurnRegistry();
    const active = registry.create({
      participantId: 'ext-1',
      conversationId: 'conv-1',
      context: {} as ToolContext,
      controller: new AbortController(),
    });
    expect(active.controller.signal.aborted).toBe(false);

    registry.close();

    expect(active.controller.signal.aborted).toBe(true);
    expect(() =>
      registry.create({
        participantId: 'ext-1',
        conversationId: 'conv-1',
        context: {} as ToolContext,
        controller: new AbortController(),
      }),
    ).toThrow(/closed/i);
  });
});
