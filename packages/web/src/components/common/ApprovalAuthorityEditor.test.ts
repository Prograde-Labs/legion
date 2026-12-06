import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import ApprovalAuthorityEditor from './ApprovalAuthorityEditor.vue';

describe('ApprovalAuthorityEditor', () => {
  it('renders wildcard unchecked with no authority', () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: { modelValue: null, availableTools: ['communicate'] },
    });
    expect((wrapper.find('[data-test="wildcard"]').element as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('wildcard reflects a "*" authority', () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: { modelValue: { tools: '*' }, availableTools: [] },
    });
    expect((wrapper.find('[data-test="wildcard"]').element as HTMLInputElement).checked).toBe(true);
  });

  it('selecting a tool emits the per-tool map; wildcard emits "*"', async () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: { modelValue: null, availableTools: ['communicate', 'shell'] },
    });
    await wrapper.get('[role="combobox"]').setValue('communicate');
    await wrapper.get('[role="option"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      tools: { communicate: true },
    });
    await wrapper.find('[data-test="wildcard"]').setValue(true);
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({ tools: '*' });
  });

  it('preserves the participants field when adding or removing a tool', async () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: {
        modelValue: { tools: { file_write: false }, participants: ['agent-a'] },
        availableTools: ['file_write'],
      },
    });
    await wrapper.get('[role="combobox"]').setValue('file_write');
    await wrapper.get('[role="option"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      tools: { file_write: true },
      participants: ['agent-a'],
    });
    await wrapper.setProps({
      modelValue: { tools: { file_write: true, older_tool: true }, participants: ['agent-a'] },
    });
    await wrapper.get('button[aria-label="Remove older_tool"]').trigger('click');
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      tools: { file_write: true, older_tool: false },
      participants: ['agent-a'],
    });
  });

  it('preserves the participants field when toggling the wildcard', async () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: {
        modelValue: { tools: {}, participants: '*' },
        availableTools: ['file_write'],
      },
    });
    await wrapper.find('[data-test="wildcard"]').setValue(true);
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      tools: '*',
      participants: '*',
    });
  });

  it('unchecking the wildcard returns to the per-tool map', async () => {
    const wrapper = mount(ApprovalAuthorityEditor, {
      props: { modelValue: { tools: '*' }, availableTools: ['communicate'] },
    });
    await wrapper.find('[data-test="wildcard"]').setValue(false);
    const emitted = wrapper.emitted('update:modelValue')?.at(-1)?.[0];
    expect(emitted).toEqual({ tools: {} });
  });
});
