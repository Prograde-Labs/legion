import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ProcessStatusDot from './ProcessStatusDot.vue';
import type { ProcessStatus } from '@legion-collective/types';

const statuses: ProcessStatus[] = ['running', 'starting', 'exited', 'killed', 'abandoned'];

describe('ProcessStatusDot', () => {
  it('renders a span element', () => {
    const w = mount(ProcessStatusDot, { props: { status: 'running' } });
    expect(w.element.tagName).toBe('SPAN');
  });

  it.each(
    statuses.map(
      (status, index) =>
        [status, ['Running', 'Starting', 'Exited', 'Stopped', 'Abandoned'][index]] as const,
    ),
  )('renders a readable label for %s', (status, label) => {
    const w = mount(ProcessStatusDot, { props: { status } });
    expect(w.text()).toBe(label);
  });
});
