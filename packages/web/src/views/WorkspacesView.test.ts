import { beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import WorkspacesView from './WorkspacesView.vue';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../composables/useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: mocks.execute }),
}));

beforeEach(() => {
  mocks.execute.mockReset();
  mocks.execute.mockImplementation(async (name: string) => {
    if (name === 'list_workspaces') {
      return {
        workspaces: [
          {
            definition: { id: 'team', name: 'Team', lifecycle: 'persistent' },
            instances: [{ id: 'ws-1', state: 'running', provider: 'local' }],
          },
        ],
        default: { instanceId: 'collective-local', rootPath: '/', legacy: false },
      };
    }
    if (name === 'create_workspace_instance') return { id: 'ws-2', state: 'stopped' };
    if (name === 'destroy_workspace_instance') return { id: 'ws-1' };
    if (name === 'start_workspace_instance') return { id: 'ws-1', state: 'running' };
    if (name === 'stop_workspace_instance') return { id: 'ws-1', state: 'stopped' };
    throw new Error(`unexpected tool: ${name}`);
  });
});

it('lists definitions and instances', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  expect(wrapper.text()).toContain('Team');
  expect(wrapper.text()).toContain('ws-1');
});

it('creates an instance through the lifecycle tool', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  await wrapper.get('[data-test="create-instance-team"]').trigger('click');
  await flushPromises();
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'create_workspace_instance' && args.definitionId === 'team',
    ),
  ).toBe(true);
});

it('calls lifecycle tools with the instance id', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  for (const [label, tool] of [
    ['Start', 'start_workspace_instance'],
    ['Stop', 'stop_workspace_instance'],
    ['Destroy', 'destroy_workspace_instance'],
  ] as const) {
    await wrapper
      .findAll('button')
      .find((button) => button.text() === label)!
      .trigger('click');
    await flushPromises();
    expect(mocks.execute).toHaveBeenCalledWith(tool, { id: 'ws-1' });
  }
});

it('rejects invalid definition JSON without calling the tool', async () => {
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  await wrapper.get('[data-test="definition-json"]').setValue('{');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Save definition')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-test="error"]').text()).toBe('Definition JSON is invalid.');
  expect(mocks.execute.mock.calls.some(([name]) => name === 'create_workspace_definition')).toBe(
    false,
  );
});

it('creates a definition from valid JSON', async () => {
  const previous = mocks.execute.getMockImplementation()!;
  const definition = { id: 'team', name: 'Team', lifecycle: 'persistent' };
  mocks.execute.mockImplementation((name: string) =>
    name === 'create_workspace_definition' ? Promise.resolve({ id: 'team' }) : previous(name),
  );
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  await wrapper.get('[data-test="definition-json"]').setValue(JSON.stringify(definition));
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Save definition')!
    .trigger('click');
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
  const wrapper = mount(WorkspacesView);
  await flushPromises();
  expect(wrapper.get('[data-test="default-error"]').text()).toContain('No default workspace');
});
