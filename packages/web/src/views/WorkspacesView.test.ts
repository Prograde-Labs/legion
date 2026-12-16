import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { ref } from 'vue';
import WorkspacesView from './WorkspacesView.vue';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../composables/useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: mocks.execute }),
}));
vi.mock('../composables/useToolAccess.js', () => ({
  useToolAccess: () => ({ can: () => 'auto', loaded: ref(true) }),
}));
vi.mock('./FilesView.vue', () => ({
  default: { name: 'FilesView', props: ['workspaceId'], template: '<div>{{ workspaceId }}</div>' },
}));

async function mountWorkspaces() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/workspaces', component: WorkspacesView }],
  });
  await router.push('/workspaces');
  const wrapper = mount(WorkspacesView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
}

const local = {
  name: 'local',
  kind: 'local',
  capabilities: { static: true, fs: true },
};
const scratch = {
  name: 'scratch',
  kind: 'memory',
  capabilities: { create: true, start: true, stop: true, destroy: true, fs: true },
};

beforeEach(() => {
  mocks.execute.mockReset();
  vi.stubGlobal('confirm', () => true);
  let state = 'running';
  mocks.execute.mockImplementation(async (name: string) => {
    if (name === 'list_workspaces') {
      return {
        providers: [local, scratch],
        workspaces: [
          {
            definition: {
              id: 'team',
              name: 'Team',
              lifecycle: 'persistent',
              defaultProvider: 'local',
              spec: { path: './team' },
            },
            instances: [{ id: 'ws-1', state: 'running', provider: 'local', definitionId: 'team' }],
            canManage: true,
          },
          {
            definition: {
              id: 'scratch',
              name: 'Scratch',
              lifecycle: 'ephemeral',
              defaultProvider: 'scratch',
              spec: {},
            },
            instances: [{ id: 'ws-2', state, provider: 'scratch', definitionId: 'scratch' }],
            canManage: true,
          },
        ],
        default: { instanceId: 'collective-local', rootPath: '/', legacy: false },
      };
    }
    if (name === 'create_workspace_instance') return { id: 'ws-2', state: 'stopped' };
    if (name === 'modify_workspace_definition') return {};
    if (name === 'destroy_workspace_instance') return { id: 'ws-2' };
    if (name === 'start_workspace_instance') state = 'running';
    else if (name === 'stop_workspace_instance') state = 'stopped';
    else if (name === 'create_workspace_definition') return {};
    else throw new Error(`unexpected tool: ${name}`);
    return { id: 'ws-2', state };
  });
});

afterEach(() => vi.unstubAllGlobals());

it('lists definitions and instances', async () => {
  const wrapper = await mountWorkspaces();
  expect(wrapper.text()).toContain('Team');
  expect(wrapper.text()).toContain('ws-1');
});

it('opens instance files within Workspaces', async () => {
  const wrapper = await mountWorkspaces();
  await wrapper.get('[data-test="open-instance-ws-1"]').trigger('click');
  await flushPromises();
  expect(wrapper.getComponent({ name: 'FilesView' }).props('workspaceId')).toBe('ws-1');
  expect(wrapper.findAll('button').map((button) => button.text())).not.toContain('Destroy');
});

it('can create a local definition without writing JSON', async () => {
  const wrapper = await mountWorkspaces();
  await wrapper.get('[data-test="new-definition"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="definition-name-input"]').setValue('Notes');
  await wrapper.get('[data-test="definition-id"]').setValue('notes');
  await wrapper.get('[data-test="definition-path"]').setValue('./notes');
  await wrapper.get('form').trigger('submit');
  expect(mocks.execute).toHaveBeenCalledWith('create_workspace_definition', {
    definition: {
      name: 'Notes',
      id: 'notes',
      lifecycle: 'persistent',
      providers: { local: {} },
      defaultProvider: 'local',
      spec: { path: './notes' },
    },
  });
});

it('edits a workspace definition using the existing values', async () => {
  const wrapper = await mountWorkspaces();
  await wrapper.get('[data-test="open-definition-team"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="edit-definition"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="definition-name-input"]').setValue('Team notes');
  await wrapper.get('form').trigger('submit');
  expect(mocks.execute).toHaveBeenCalledWith('modify_workspace_definition', {
    id: 'team',
    patch: expect.objectContaining({ name: 'Team notes', spec: { path: './team' } }),
  });
});

it('creates an instance through the lifecycle tool', async () => {
  const wrapper = await mountWorkspaces();
  await wrapper.get('[data-test="open-definition-scratch"]').trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="create-instance-scratch"]').trigger('click');
  await flushPromises();
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'create_workspace_instance' && args.definitionId === 'scratch',
    ),
  ).toBe(true);
});

it('calls lifecycle tools with the instance id', async () => {
  const wrapper = await mountWorkspaces();
  await wrapper.get('[data-test="open-instance-ws-2"]').trigger('click');
  await flushPromises();
  for (const [label, tool] of [
    ['Stop', 'stop_workspace_instance'],
    ['Start', 'start_workspace_instance'],
    ['Destroy', 'destroy_workspace_instance'],
  ] as const) {
    await wrapper
      .findAll('button')
      .find((button) => button.text() === label)!
      .trigger('click');
    await flushPromises();
    expect(mocks.execute).toHaveBeenCalledWith(tool, { id: 'ws-2' });
  }
});

async function openAdvancedJson(wrapper: ReturnType<typeof mount>) {
  await wrapper.get('[data-test="new-definition"]').trigger('click');
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Advanced JSON')!
    .trigger('click');
}

it('rejects invalid definition JSON without calling the tool', async () => {
  const wrapper = await mountWorkspaces();
  await openAdvancedJson(wrapper);
  await wrapper.get('[data-test="definition-json"]').setValue('{');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(wrapper.get('[data-test="definition-error"]').text()).toBe('Definition JSON is invalid.');
  expect(mocks.execute.mock.calls.some(([name]) => name === 'create_workspace_definition')).toBe(
    false,
  );
});

it('creates a definition from valid JSON', async () => {
  const previous = mocks.execute.getMockImplementation()!;
  const definition = {
    id: 'notes',
    name: 'Notes',
    lifecycle: 'persistent',
    defaultProvider: 'local',
    spec: { path: './notes' },
    providers: { local: {} },
  };
  mocks.execute.mockImplementation((name: string) =>
    name === 'create_workspace_definition' ? Promise.resolve({ id: 'team' }) : previous(name),
  );
  const wrapper = await mountWorkspaces();
  await openAdvancedJson(wrapper);
  await wrapper.get('[data-test="definition-json"]').setValue(JSON.stringify(definition));
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(mocks.execute).toHaveBeenCalledWith('create_workspace_definition', { definition });
});

it('shows the default workspace error when present', async () => {
  const previous = mocks.execute.getMockImplementation()!;
  mocks.execute.mockImplementation((name: string) =>
    name === 'list_workspaces'
      ? Promise.resolve({
          workspaces: [],
          default: null,
          defaultError: 'No default workspace',
        })
      : previous(name),
  );
  const wrapper = await mountWorkspaces();
  expect(wrapper.get('[data-test="default-error"]').text()).toContain('No default workspace');
});
