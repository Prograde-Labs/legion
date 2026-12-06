import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ToolDetailPanel from './ToolDetailPanel.vue';

describe('ToolDetailPanel', () => {
  afterEach(() => vi.restoreAllMocks());

  it('leads with verbatim content and keeps separate tool data available', async () => {
    const content = '  first line\nsecond line  ';
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const panel = mount(ToolDetailPanel, {
      props: { payload: { result: { status: 'success', data: { count: 2 }, content } } },
    });

    expect(panel.get('[data-test="readable-result"]').element.textContent).toBe(content);
    expect(panel.get('[data-test="tool-data"]').text()).toContain('"count": 2');
    expect(panel.get('[data-test="model-output"] pre').element.textContent).toBe(content);
    await panel.get('button').trigger('click');
    await flushPromises();
    expect(copy).toHaveBeenCalledWith(content);
    expect(panel.get('[role="status"]').text()).toBe('Copied.');
  });

  it('distinguishes empty model content from missing content', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const panel = mount(ToolDetailPanel, {
      props: { payload: { result: { status: 'success', data: 'fallback', content: '' } } },
    });

    expect(panel.get('[data-test="readable-result"]').text()).toBe('Empty output.');
    expect(panel.get('[data-test="model-output"]').text()).toContain('Empty output.');
    await panel.get('button').trigger('click');
    expect(copy).toHaveBeenCalledWith('');
  });

  it('shows readable data but copies the compact model output', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const panel = mount(ToolDetailPanel, {
      props: { payload: { result: { status: 'success', data: { count: 2 } } } },
    });

    expect(panel.get('[data-test="readable-result"]').text()).toContain('"count": 2');
    await panel.get('button').trigger('click');
    expect(copy).toHaveBeenCalledWith('{"status":"success","data":{"count":2}}');
  });

  it('shows errors and leaves model output available if copying fails', async () => {
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Copy blocked'));
    const panel = mount(ToolDetailPanel, {
      props: { payload: { result: { status: 'error', error: 'File not found' } } },
    });

    expect(panel.get('[data-test="panel-status"]').text()).toBe('error');
    expect(panel.text()).toContain('File not found');
    expect(panel.get('[data-test="model-output"] pre').element.textContent).toBe(
      '{"status":"error","error":"File not found"}',
    );
    await panel.get('button').trigger('click');
    await flushPromises();
    expect(panel.get('[role="status"]').text()).toBe('Could not copy.');
  });

  it('does not offer model output before there is a result', () => {
    const panel = mount(ToolDetailPanel, { props: { payload: {} } });

    expect(panel.get('[data-test="panel-status"]').text()).toBe('pending');
    expect(panel.find('[data-test="model-output"]').exists()).toBe(false);
    expect(panel.find('button').exists()).toBe(false);
  });
});
