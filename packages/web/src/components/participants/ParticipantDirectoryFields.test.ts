import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ParticipantDirectoryFields from './ParticipantDirectoryFields.vue';

const ROSTER = [
  { id: 'alice', name: 'Alice', type: 'user', tools: {} },
  { id: 'bob', name: 'Bob', type: 'user', tools: {} },
] as never;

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
    expect(wrapper.find('[data-test="contact-id-input"]').exists()).toBe(false);
    await wrapper.find('[data-test="restrict-toggle"]').setValue(true);
    expect(wrapper.emitted('update:restricted')?.[0]).toEqual([true]);
    const restricted = mountFields({ restricted: true });
    expect(restricted.find('[data-test="contact-id-input"]').exists()).toBe(true);
  });

  it('toggles roster contacts', async () => {
    const wrapper = mountFields({ restricted: true });
    const checkbox = wrapper.find('[data-test="contact-alice"]');
    await checkbox.setValue(true);
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['alice']]);
  });

  it('adds a free-text participant id', async () => {
    const wrapper = mountFields({ restricted: true });
    await wrapper.find('[data-test="contact-id-input"]').setValue('outside');
    await wrapper.find('[data-test="add-contact"]').trigger('click');
    expect(wrapper.emitted('update:contacts')?.[0]).toEqual([['outside']]);
  });

  it('emits comma-separated groups and contact groups', async () => {
    const wrapper = mountFields();
    await wrapper.find('[data-test="groups-input"]').setValue('eng, ops, eng');
    expect(wrapper.emitted('update:groups')?.[0]).toEqual([['eng', 'ops']]);
    const restricted = mountFields({ restricted: true });
    await restricted.find('[data-test="contact-groups-input"]').setValue('eng');
    expect(restricted.emitted('update:contactGroups')?.[0]).toEqual([['eng']]);
  });
});
