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
    expect(panel.get('details > summary').text()).toBe('Inputs');
    expect(panel.get('[data-test="tool-result-details"] > summary').text()).toBe('Tool Result');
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

  it('shows errors and reports when copying the raw result fails', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Blocked'));
    const panel = mount(ToolDetailPanel, {
      props: { payload: { result: { status: 'error', error: 'File not found' } } },
    });

    expect(panel.get('[data-test="panel-status"]').text()).toBe('error');
    expect(panel.text()).toContain('File not found');
    await panel.get('button').trigger('click');
    await flushPromises();
    expect(copy).toHaveBeenCalledWith('{"status":"error","error":"File not found"}');
    expect(panel.get('[role="status"]').text()).toBe('Could not copy.');
  });

  it('does not offer a result section or copy action before there is a result', () => {
    const panel = mount(ToolDetailPanel, { props: { payload: {} } });

    expect(panel.get('[data-test="panel-status"]').text()).toBe('pending');
    expect(panel.find('[data-test="tool-result-details"]').exists()).toBe(false);
    expect(panel.find('button').exists()).toBe(false);
  });
});
