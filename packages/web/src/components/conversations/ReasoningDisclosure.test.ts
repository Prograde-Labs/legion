import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import MarkdownContent from '../MarkdownContent.vue';
import ReasoningDisclosure from './ReasoningDisclosure.vue';

const global = {
  stubs: {
    MarkdownContent: {
      name: 'MarkdownContent',
      props: ['content'],
      template: '<div data-markdown-content>{{ content }}</div>',
    },
  },
};

describe('ReasoningDisclosure', () => {
  it('renders persisted reasoning collapsed through MarkdownContent', () => {
    const wrapper = mount(ReasoningDisclosure, {
      props: { content: '**analysis**', streaming: false },
      global,
    });

    const details = wrapper.get('details[data-reasoning]');
    expect(details.attributes('open')).toBeUndefined();
    expect(details.get('summary').text()).toBe('Reasoning');
    expect(wrapper.getComponent(MarkdownContent).props('content')).toBe('**analysis**');
  });

  it('keeps the same disclosure and the user’s open state when streaming ends', async () => {
    const wrapper = mount(ReasoningDisclosure, {
      props: { content: 'live thought', streaming: true },
      global,
    });

    const details = wrapper.get<HTMLDetailsElement>('details[data-streaming-reasoning]');
    expect(details.element.open).toBe(false);
    details.element.open = true;
    await wrapper.setProps({ streaming: false, content: 'final thought' });
    expect(wrapper.get('details[data-reasoning]').element).toBe(details.element);
    expect(details.element.open).toBe(true);
    expect(details.attributes('data-streaming-reasoning')).toBeUndefined();
    expect(wrapper.getComponent(MarkdownContent).props('content')).toBe('final thought');
  });
});
