import { it, expect, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import FilesView from './FilesView.vue';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../composables/useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: mocks.execute }),
}));
const authToken = ref('test-session');
vi.mock('../composables/useAuth.js', () => ({
  useAuth: () => ({ getToken: () => authToken.value }),
}));

async function view(grants: Record<string, string> = { file_list: 'auto', file_read: 'auto' }) {
  authToken.value = 'test-session';
  mocks.execute.mockReset();
  mocks.execute.mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: grants };
    if (name === 'file_list')
      return {
        rootId: 'root',
        entries:
          args.path === '.'
            ? [
                { name: 'folder', type: 'directory', path: 'folder' },
                { name: '.note', type: 'file', path: '.note', deleteToken: 'observed' },
                { name: 'link', type: 'other' },
                { name: 'ΟΣ.txt', type: 'file', path: 'ΟΣ.txt' },
              ]
            : [],
      };
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'one\ntwo\n', bom: true, eol: 'crlf' };
    if (name === 'file_write') return { revision: 'r2' };
    throw new Error('test fixture does not know this tool');
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: FilesView }],
  });
  await router.push('/');
  const wrapper = mount(FilesView, { global: { plugins: [router] } });
  await flushPromises();
  return wrapper;
}

it('lists visible entries, drills into an empty folder, and does not follow nonactionable rows', async () => {
  const wrapper = await view();
  expect(wrapper.text()).toContain('.note');
  expect(wrapper.text()).toContain('link');
  expect(wrapper.find('[data-test="entry-link"] button').exists()).toBe(false);
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('No files yet');
  expect(mocks.execute).toHaveBeenCalledWith('file_list', {
    mode: 'guarded',
    path: 'folder',
    rootId: 'root',
  });
  expect(wrapper.find('[data-test="create-file"]').exists()).toBe(false);
  wrapper.unmount();
});

it('retains a dirty draft on conflict and serializes BOM and CRLF', async () => {
  const wrapper = await view({ file_list: 'auto', file_read: 'auto', file_write: 'auto' });
  await wrapper.get('[data-test="entry-.note"] button').trigger('click');
  await flushPromises();
  await wrapper.get('textarea').setValue('my\ndraft\n');
  mocks.execute.mockRejectedValueOnce(
    Object.assign(new Error('The entry changed'), { code: 'conflict' }),
  );
  await wrapper.get('[data-test="save"]').trigger('click');
  await flushPromises();
  expect(mocks.execute).toHaveBeenCalledWith('file_write', {
    path: '.note',
    mode: 'conditional',
    rootId: 'root',
    revision: 'r1',
    content: '\ufeffmy\r\ndraft\r\n',
  });
  expect(wrapper.get('textarea').element.value).toBe('my\ndraft\n');
  expect(wrapper.find('[data-test="save"]').exists()).toBe(false);
  wrapper.unmount();
});

it('finds text in a read-only buffer', async () => {
  const wrapper = await view();
  await wrapper.get('[data-test="entry-.note"] button').trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="find"]').setValue('two');
  await wrapper
    .get('[data-test="find-next"]')
    .element.closest('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(wrapper.get('textarea').element.selectionStart).toBe(4);
  expect(wrapper.get('textarea').element.selectionEnd).toBe(7);
  expect(wrapper.find('[data-test="save"]').exists()).toBe(false);
  wrapper.unmount();
});

it('makes a second save use LF after all CRLF newlines were removed', async () => {
  const wrapper = await view({ file_list: 'auto', file_read: 'auto', file_write: 'auto' });
  const previous = mocks.execute.getMockImplementation()!;
  mocks.execute.mockImplementation((name, args) =>
    name === 'file_list' && args.baseline
      ? Promise.resolve({
          rootId: 'root',
          baselineCurrent: true,
          entries: [{ name: '.note', path: '.note', type: 'file' }],
        })
      : previous(name, args),
  );
  await wrapper.get('[data-test="entry-.note"] button').trigger('click');
  await flushPromises();
  await wrapper.get('textarea').setValue('text');
  await wrapper.get('[data-test="save"]').trigger('click');
  await flushPromises();
  await wrapper.get('textarea').setValue('text\nmore');
  await wrapper.get('[data-test="save"]').trigger('click');
  await flushPromises();
  expect(mocks.execute).toHaveBeenLastCalledWith('file_list', {
    path: '.',
    mode: 'guarded',
    rootId: 'root',
    watchedPath: '.note',
    baseline: 'r2',
  });
  expect(mocks.execute).toHaveBeenCalledWith(
    'file_write',
    expect.objectContaining({ revision: 'r2', content: '\ufefftext\nmore' }),
  );
  wrapper.unmount();
});

it('does not fetch workspace data when a direct grant is absent', async () => {
  for (const grants of [
    { file_list: 'auto' },
    { file_read: 'auto' },
    { file_list: 'auto', file_read: 'requires_approval' },
  ]) {
    const wrapper = await view(grants as Record<string, string>);
    expect(wrapper.text()).toContain('Files requires direct permission to list and read files.');
    expect(mocks.execute.mock.calls.map(([name]) => name)).toEqual(['list_tools']);
    wrapper.unmount();
  }
});

it('never exposes mutation controls if guarded bootstrap is unavailable', async () => {
  const wrapper = await view({ file_list: 'auto', file_read: 'auto', file_write: 'auto' });
  const previous = mocks.execute.getMockImplementation()!;
  mocks.execute.mockImplementation((name, args) =>
    name === 'file_list'
      ? Promise.reject(
          Object.assign(new Error('Workspace setup unavailable'), {
            code: 'workspace_unavailable',
          }),
        )
      : previous(name, args),
  );
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Refresh')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('Files is unavailable for this workspace.');
  expect(wrapper.find('[data-test="create-file"]').exists()).toBe(false);
  expect(wrapper.text()).not.toContain('.note');
  wrapper.unmount();
});

it('filters only the current listing and clears the filter when navigating folders', async () => {
  const wrapper = await view();
  const filter = wrapper.get('[aria-label="Filter folder"]');
  const callCount = mocks.execute.mock.calls.length;
  const names = () => wrapper.findAll('.entry-name bdi').map((node) => node.text());
  expect(names()).toEqual(['folder', '.note', 'link', 'ΟΣ.txt']);
  await filter.setValue('.');
  expect(names()).toEqual(['.note', 'ΟΣ.txt']);
  await filter.setValue('Σ');
  expect(names()).toEqual(['ΟΣ.txt']);
  await filter.setValue('FoL');
  expect(wrapper.find('[data-test="entry-.note"]').exists()).toBe(false);
  expect(wrapper.find('[data-test="entry-link"]').exists()).toBe(false);
  expect(mocks.execute.mock.calls.length).toBe(callCount);
  await filter.setValue('never-matches');
  expect(wrapper.text()).toContain('No matching entries');
  await filter.setValue('FoL');
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  await flushPromises();
  expect((filter.element as HTMLInputElement).value).toBe('');
  await wrapper.get('[aria-label="Folder path"] button').trigger('click');
  await flushPromises();
  expect(wrapper.find('[data-test="entry-.note"]').exists()).toBe(true);
  expect(wrapper.find('[data-test="entry-link"]').exists()).toBe(true);
  await filter.setValue('folder');
  authToken.value = 'another-session';
  await flushPromises();
  expect((wrapper.get('[aria-label="Filter folder"]').element as HTMLInputElement).value).toBe('');
  expect(names()).toEqual(['folder', '.note', 'link', 'ΟΣ.txt']);
  wrapper.unmount();
});

it('marks the open row and presents revision and draft status separately', async () => {
  const wrapper = await view({ file_list: 'auto', file_read: 'auto', file_write: 'auto' });
  const row = wrapper.get('[data-test="entry-.note"] button');
  await row.trigger('click');
  await flushPromises();
  expect(row.attributes('aria-current')).toBe('true');
  expect(wrapper.text()).toContain('CRLF');
  expect(wrapper.text()).toContain('Saved');
  await wrapper.get('textarea').setValue('changed');
  expect(wrapper.text()).toContain('Unsaved changes');
  wrapper.unmount();
});
