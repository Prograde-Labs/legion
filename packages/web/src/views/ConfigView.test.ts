import { describe, expect, it, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createRouter, createWebHashHistory } from 'vue-router';
import ConfigView from './ConfigView.vue';
import ProviderSlideOver from '../components/config/ProviderSlideOver.vue';
import { useToolAccess } from '../composables/useToolAccess.js';

vi.mock('../composables/useToolAccess.js', () => ({ useToolAccess: vi.fn() }));

function mockCan(can: (tool: string) => 'auto' | 'requires_approval' | 'hidden'): void {
  vi.mocked(useToolAccess).mockReturnValue({ can } as never);
}

function toolResponse(_tool: string, data: unknown): Response {
  return new Response(JSON.stringify({ result: { status: 'success', data } }), { status: 200 });
}

// useLegionApi reads the auth token from localStorage-backed refs seeded at module
// init — seed at hoist time (before the module graph initializes).
vi.hoisted(() => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('legion-token', 'tok-123');
  localStorage.setItem('legion-expires-at', String(exp));
});

const CODEX_PROVIDER = {
  name: 'Codex',
  type: 'codex' as const,
  priority: 5,
};

function stubCodexFetch(
  status: Record<string, unknown>,
  usage: Record<string, unknown>,
): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      tool: string;
      args: { providerName?: string };
    };
    if (body.tool === 'list_providers') return toolResponse('list_providers', [CODEX_PROVIDER]);
    if (body.tool === 'get_routing') {
      return toolResponse('get_routing', { system: {}, workspace: {} });
    }
    if (body.tool === 'openai_auth_status') {
      const value = status[body.args.providerName ?? ''];
      if (value instanceof Error) throw value;
      return toolResponse('openai_auth_status', value);
    }
    if (body.tool === 'openai_usage') {
      const value = usage[body.args.providerName ?? ''];
      if (value instanceof Error) throw value;
      return toolResponse('openai_usage', value);
    }
    return toolResponse(body.tool, {});
  });
}

describe('ConfigView codex usage', () => {
  it('ignores stale account results after a newer load completes', async () => {
    let finishOld!: (value: Response) => void;
    const oldStatus = new Promise<Response>((resolve) => {
      finishOld = resolve;
    });
    let statuses = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const { tool } = JSON.parse(String(init?.body));
        if (tool === 'list_providers') return toolResponse(tool, [CODEX_PROVIDER]);
        if (tool === 'get_routing') return toolResponse(tool, { system: {}, workspace: {} });
        if (tool === 'openai_auth_status') {
          statuses++;
          return statuses === 1
            ? oldStatus
            : toolResponse(tool, { signedIn: true, email: 'new@example.com' });
        }
        if (tool === 'openai_usage') return toolResponse(tool, { windows: [], capturedAt: '' });
        return toolResponse(tool, {});
      }),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() => expect(statuses).toBe(1));
    wrapper.findComponent(ProviderSlideOver).vm.$emit('saved');
    await vi.waitFor(() => expect(wrapper.text()).toContain('new@example.com'));
    finishOld(toolResponse('openai_auth_status', { signedIn: true, email: 'old@example.com' }));
    await flushPromises();
    expect(wrapper.text()).toContain('new@example.com');
    expect(wrapper.text()).not.toContain('old@example.com');
    wrapper.unmount();
  });

  it('ignores an older provider list after a newer load', async () => {
    let finishOld!: (value: Response) => void;
    const oldList = new Promise<Response>((resolve) => {
      finishOld = resolve;
    });
    let lists = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const { tool } = JSON.parse(String(init?.body));
        if (tool === 'list_providers')
          return ++lists === 1 ? oldList : toolResponse(tool, [CODEX_PROVIDER]);
        if (tool === 'get_routing') return toolResponse(tool, { system: {}, workspace: {} });
        if (tool === 'openai_auth_status') return toolResponse(tool, { signedIn: false });
        return toolResponse(tool, {});
      }),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() => expect(lists).toBe(1));
    wrapper.findComponent(ProviderSlideOver).vm.$emit('saved');
    await vi.waitFor(() => expect(wrapper.text()).toContain('Codex'));
    finishOld(
      toolResponse('list_providers', [{ name: 'Old', type: 'openai-compatible', priority: 1 }]),
    );
    await flushPromises();
    expect(wrapper.text()).toContain('Codex');
    expect(wrapper.text()).not.toContain('Old');
    wrapper.unmount();
  });
  it('renders the account and remaining usage for codex providers', async () => {
    vi.stubGlobal(
      'fetch',
      stubCodexFetch(
        { Codex: { signedIn: true, email: 'user@example.com', plan: 'plus' } },
        {
          Codex: {
            planType: 'plus',
            windows: [
              {
                label: '5-hour',
                usedPercent: 12,
                remainingPercent: 88,
                windowSeconds: 18000,
                resetAt: null,
              },
              {
                label: 'Weekly',
                usedPercent: 40,
                remainingPercent: 60,
                windowSeconds: 604800,
                resetAt: null,
              },
            ],
            capturedAt: '2026-11-17T05:00:00.000Z',
          },
        },
      ),
    );
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await vi.waitFor(() => expect(wrapper.text()).toContain('user@example.com'));
    expect(wrapper.text()).toContain('plus');
    expect(wrapper.find('[data-test="provider-usage"]').text()).toBe('5h 88% · 7d 60%');
    const link = wrapper.find('a[href="https://chatgpt.com/settings/usage"]');
    expect(link.text()).toBe('Manage usage');
    expect(link.attributes('target')).toBe('_blank');
    expect(link.attributes('rel')).toBe('noreferrer');
    wrapper.unmount();
  });

  it('shows sign-in and an em dash for unsigned codex providers', async () => {
    vi.stubGlobal('fetch', stubCodexFetch({ Codex: { signedIn: false } }, {}));
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="provider-usage"]').text()).toContain('Sign in'),
    );
    wrapper.unmount();
  });

  it('shows an em dash for non-codex providers', async () => {
    vi.stubGlobal('fetch', stubProviderFetch());
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await vi.waitFor(() => expect(wrapper.find('[data-test="provider-usage"]').text()).toBe('—'));
    expect(wrapper.text()).not.toContain('Manage usage');
    wrapper.unmount();
  });

  it('keeps the table available when usage fails', async () => {
    vi.stubGlobal(
      'fetch',
      stubCodexFetch(
        { Codex: { signedIn: true, email: 'user@example.com' } },
        { Codex: new Error('usage failed') },
      ),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="provider-usage"]').text()).toBe('Unavailable'),
    );
    expect(wrapper.text()).toContain('user@example.com · ChatGPT');
    expect(wrapper.find('[data-test="provider-row"]').text()).toContain('Codex');
    expect(wrapper.text()).not.toContain('usage failed');
    wrapper.unmount();
  });

  it('keeps the table available when auth status fails', async () => {
    vi.stubGlobal('fetch', stubCodexFetch({ Codex: new Error('status failed') }, {}));
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await flushPromises();
    expect(wrapper.find('[data-test="provider-usage"]').text()).toBe('Sign in');
    expect(wrapper.find('[data-test="provider-row"]').text()).toContain('Codex');
    expect(wrapper.text()).not.toContain('status failed');
    wrapper.unmount();
  });

  it.each([
    { windows: [], expected: '—' },
    {
      windows: [
        {
          label: 'Daily',
          usedPercent: null,
          remainingPercent: null,
          windowSeconds: 86400,
          resetAt: null,
        },
      ],
      expected: 'Daily —',
    },
  ])('renders $expected for incomplete usage windows', async ({ windows, expected }) => {
    vi.stubGlobal(
      'fetch',
      stubCodexFetch(
        { Codex: { signedIn: true } },
        { Codex: { windows, capturedAt: '2026-11-17T05:00:00.000Z' } },
      ),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });

    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="provider-usage"]').text()).toBe(expected),
    );
    wrapper.unmount();
  });
});

const router = createRouter({
  history: createWebHashHistory(),
  routes: [{ path: '/config', component: ConfigView }],
});

beforeEach(() => {
  mockCan(() => 'auto');
  localStorage.clear();
  vi.unstubAllGlobals();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  localStorage.setItem('legion-token', 'tok-123');
  localStorage.setItem('legion-expires-at', String(exp));
});

const PROVIDER = {
  name: 'local',
  type: 'openai-compatible' as const,
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'sk-secret',
  priority: 10,
};

function stubProviderFetch(
  handler: (tool: string) => Response = () => toolResponse('', []),
): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.tool === 'list_providers')
      return Promise.resolve(toolResponse('list_providers', [PROVIDER]));
    if (body.tool === 'get_routing')
      return Promise.resolve(toolResponse('get_routing', { system: {}, workspace: {} }));
    return Promise.resolve(handler(body.tool));
  });
}

describe('ConfigView provider errors', () => {
  it('filters providers by name and type and can clear a search with no matches', async () => {
    vi.stubGlobal('fetch', stubProviderFetch());
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await flushPromises();
    const search = wrapper.get('input[aria-label="Search providers"]');
    await search.setValue(' LOCAL ');
    expect(wrapper.findAll('[data-test="provider-row"]')).toHaveLength(1);
    await search.setValue('openai-compatible');
    expect(wrapper.findAll('[data-test="provider-row"]')).toHaveLength(1);
    await search.setValue('anthropic');
    expect(wrapper.findAll('[data-test="provider-row"]')).toHaveLength(0);
    expect(wrapper.text()).toContain('No providers match');
    await wrapper.get('[data-test="clear-provider-search"]').trigger('click');
    expect(wrapper.findAll('[data-test="provider-row"]')).toHaveLength(1);
    wrapper.unmount();
  });

  it('does not delete a provider without confirmation', async () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    const fetchMock = stubProviderFetch();
    vi.stubGlobal('fetch', fetchMock);
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="provider-delete"]').exists()).toBe(true),
    );
    await wrapper.find('[data-test="provider-delete"]').trigger('click');
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/execute?stream=false',
      expect.objectContaining({ body: expect.stringContaining('delete_provider') }),
    );
    wrapper.unmount();
  });

  it('shows an error banner when delete fails after confirmation', async () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    vi.stubGlobal(
      'fetch',
      stubProviderFetch(() => {
        return new Response(
          JSON.stringify({ result: { status: 'error', error: 'delete failed' } }),
          {
            status: 200,
          },
        );
      }),
    );
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="provider-delete"]').exists()).toBe(true),
    );
    await wrapper.find('[data-test="provider-delete"]').trigger('click');
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="delete-error"]').text()).toContain('delete failed'),
    );
    wrapper.unmount();
  });
});

describe('ConfigView theming', () => {
  it('uses token utilities, not raw colors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ result: { status: 'success', data: [] } }), {
            status: 200,
          }),
        ),
      ),
    );
    await router.push('/config');
    await router.isReady();
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    const html = wrapper.html();
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
    expect(html).not.toContain('navy-');
    wrapper.unmount();
  });

  it('shows one section at a time and keeps the other editors mounted', async () => {
    vi.stubGlobal('fetch', stubProviderFetch());
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    const providers = wrapper.get('#config-providers');
    const routing = wrapper.get('#config-routing');
    const mcp = wrapper.get('#config-mcp');
    const routingButton = wrapper.get('button[aria-controls="config-routing"]');
    const draft = routing.element.querySelector('input');
    expect(draft).not.toBeNull();
    expect(providers.isVisible()).toBe(true);
    expect(routing.isVisible()).toBe(false);
    await routingButton.trigger('click');
    expect(routingButton.attributes('aria-current')).toBe('true');
    expect(routing.isVisible()).toBe(true);
    expect(providers.isVisible()).toBe(false);
    await wrapper.get('button[aria-controls="config-mcp"]').trigger('click');
    expect(mcp.isVisible()).toBe(true);
    expect(routing.isVisible()).toBe(false);
    await routingButton.trigger('click');
    expect(routing.element.querySelector('input')).toBe(draft);
    await flushPromises();
    wrapper.unmount();
  });

  it('renders existing system routing after load', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.tool === 'list_providers') return toolResponse('list_providers', []);
        if (body.tool === 'get_routing')
          return toolResponse('get_routing', {
            system: { models: { 'DeepSeek-V4.1-Flash-1017': ['local'] } },
            workspace: {},
          });
        return toolResponse(body.tool, {});
      }),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() => expect(wrapper.text()).toContain('DeepSeek-V4.1-Flash-1017'));
    wrapper.unmount();
  });

  it('shows the provider load failure and retry within Model routing', async () => {
    const fetchMock = stubProviderFetch();
    let failProviders = true;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (failProviders && JSON.parse(String(init?.body)).tool === 'list_providers') {
        failProviders = false;
        throw new Error('provider list unavailable');
      }
      return fetchMock(url, init);
    });
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await wrapper.get('button[aria-controls="config-routing"]').trigger('click');
    const routing = wrapper.get('#config-routing');
    await vi.waitFor(() =>
      expect(routing.get('[role="alert"]').text()).toContain('provider list unavailable'),
    );
    await routing.get('[role="alert"] button').trigger('click');
    await vi.waitFor(() =>
      expect(wrapper.get('[data-test="provider-row"]').text()).toContain('local'),
    );
    expect(routing.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('hides provider save/delete affordances without write access', async () => {
    mockCan((t) => (t === 'list_providers' || t === 'get_routing' ? 'auto' : 'hidden'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(JSON.stringify({ result: { status: 'success', data: [] } }), {
            status: 200,
          }),
        ),
      ),
    );
    const wrapper = mount(ConfigView, { global: { plugins: [router] } });
    await vi.waitFor(() => expect(wrapper.text()).toContain('No providers configured'));
    expect(wrapper.text()).not.toContain('+ Add provider');
    expect(wrapper.text()).not.toContain('Add one to get started');
    wrapper.unmount();
  });
});
