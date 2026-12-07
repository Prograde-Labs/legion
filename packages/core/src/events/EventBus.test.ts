import { EventBus } from './EventBus.js';

describe('EventBus', () => {
  it('delivers a typed payload to a subscriber', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on('message:sent', (p) => seen.push(p.messageId));
    bus.emit('message:sent', {
      conversationId: 'c1',
      senderId: 'a',
      recipientId: 'b',
      messageId: 'm1',
    });
    expect(seen).toEqual(['m1']);
  });

  it('supports multiple subscribers and unsubscribe', () => {
    const bus = new EventBus();
    let count = 0;
    const off = bus.on('process:ready', () => (count += 1));
    bus.on('process:ready', () => (count += 1));
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(count).toBe(2);
    off();
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(count).toBe(3);
  });

  it('once fires a handler a single time', () => {
    const bus = new EventBus();
    let count = 0;
    bus.once('iteration', () => (count += 1));
    bus.emit('iteration', { conversationId: 'c', participantId: 'a', iteration: 1 });
    bus.emit('iteration', { conversationId: 'c', participantId: 'a', iteration: 2 });
    expect(count).toBe(1);
  });

  it('does not run handlers added during the current emit', () => {
    const bus = new EventBus();
    const calls: string[] = [];
    const lateHandler = () => calls.push('late');

    bus.on('process:ready', () => {
      calls.push('first');
      bus.on('process:ready', lateHandler);
    });

    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(calls).toEqual(['first']);

    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(calls).toEqual(['first', 'first', 'late']);
  });

  it('isolates subscriber errors so other handlers still run', () => {
    const bus = new EventBus();
    let reached = false;
    bus.on('process:ready', () => {
      throw new Error('boom');
    });
    bus.on('process:ready', () => (reached = true));
    expect(() =>
      bus.emit('process:ready', { workspaceRoot: '/w', environment: null }),
    ).not.toThrow();
    expect(reached).toBe(true);
  });

  it('calls onError with the event name and error when a subscriber throws', () => {
    const errors: Array<{ event: string; err: unknown }> = [];
    const bus = new EventBus({
      onError: (event, err) => errors.push({ event, err }),
    });
    const boom = new Error('boom');
    bus.on('process:ready', () => {
      throw boom;
    });
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(errors).toHaveLength(1);
    expect(errors[0].event).toBe('process:ready');
    expect(errors[0].err).toBe(boom);
  });
});

describe('EventBus: onAny', () => {
  it('receives every named event', () => {
    const bus = new EventBus();
    const calls: [string, unknown][] = [];
    bus.onAny((event, payload) => calls.push([event, payload]));
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    bus.emit('iteration', { conversationId: 'c', participantId: 'p', iteration: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toBe('process:ready');
    expect(calls[1][0]).toBe('iteration');
  });

  it('offAny stops the handler from receiving further events', () => {
    const bus = new EventBus();
    let count = 0;
    const off = bus.onAny(() => (count += 1));
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    off();
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(count).toBe(1);
  });

  it('onAny does not interfere with typed on() listeners', () => {
    const bus = new EventBus();
    let typed = 0;
    let any = 0;
    bus.on('process:ready', () => (typed += 1));
    bus.onAny(() => (any += 1));
    bus.emit('process:ready', { workspaceRoot: '/w', environment: null });
    expect(typed).toBe(1);
    expect(any).toBe(1);
  });
});
