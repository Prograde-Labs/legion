import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ParticipantDirectoryFields from './ParticipantDirectoryFields.vue';
import type { BaseParticipant } from '@legion-collective/types';

const ROSTER: BaseParticipant[] = [
  { id: 'alice', name: 'Alice', type: 'user', tools: {}, groups: ['Engineering'] },
  { id: 'bob', name: 'Bob', type: 'user', tools: {} },
];

function mountFields(overrides: Record<string, unknown> = {}) {
  return mount(ParticipantDirectoryFields, {
    props: {
      groups: [],
      contacts: [],
      contactGroups: [],
      restricted: false,
      roster: ROSTER,
      ...overrides,
    },
  });
}

describe('ParticipantDirectoryFields', () => {
  it('shows contacts only when restricted', async () => {
    const wrapper = mountFields();
    expect(wrapper.find('[aria-label="Outbound participants"]').exists()).toBe(false);
    await wrapper.find('[data-test="restrict-toggle"]').setValue(true);
    expect(wrapper.emitted('update:restricted')?.[0]).toEqual([true]);
    const restricted = mountFields({ restricted: true });
    expect(restricted.find('[aria-label="Outbound participants"]').exists()).toBe(true);
  });

  it('searches roster contacts and keeps off-roster selections removable', async () => {
    const wrapper = mountFields({ restricted: true, contacts: ['unlisted'] });
    await wrapper.get('input[aria-label="Outbound participants"]').setValue('ali');
    const option = wrapper.get('[role="option"]:not(:last-child)');
    expect(option.text()).toContain('Alice');
    await option.trigger('click');
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['unlisted', 'alice']]);
    await wrapper.setProps({ contacts: ['unlisted', 'alice'] });
    await wrapper.get('button[aria-label="Remove unlisted"]').trigger('click');
    expect(wrapper.emitted('update:contacts')?.at(-1)).toEqual([['alice']]);
  });

  it('adds a free-text participant id', async () => {
    const wrapper = mountFields({ restricted: true });
    await wrapper.get('input[aria-label="Outbound participants"]').setValue('outside');
    await wrapper.get('[role="option"]').trigger('click');
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['outside']]);
  });

  it('uses existing group spellings and offers explicit creation for new groups', async () => {
    const wrapper = mountFields({ restricted: true });
    const membership = wrapper.get('input[aria-label="Group membership"]');
    await membership.setValue(' engineering ');
    expect(wrapper.findAll('[role="option"]').map((option) => option.text())).toEqual([
      'Engineering',
    ]);
    await membership.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('update:groups')?.[0]).toEqual([['Engineering']]);

    const outbound = wrapper.get('input[aria-label="Outbound groups"]');
    await outbound.setValue('ops');
    expect(wrapper.get('[role="option"]').text()).toContain('Add group name “ops”');
    await wrapper.get('[role="option"]').trigger('click');
    expect(wrapper.emitted('update:contactGroups')?.[0]).toEqual([['ops']]);
  });
});
