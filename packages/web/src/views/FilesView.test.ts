import { beforeEach, it, expect, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import FilesView from './FilesView.vue';
import { displayFilePath } from '../composables/workspace-file-paths.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import { useWorkspaceFiles } from '../composables/useWorkspaceFiles.js';

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../composables/useLegionApi.js', () => ({
  useLegionApi: () => ({ execute: mocks.execute }),
}));
const authToken = ref('test-session');
vi.mock('../composables/useAuth.js', () => ({
  useAuth: () => ({ getToken: () => authToken.value }),
}));
beforeEach(() => useToolAccess().__resetForTests());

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
            : args.path === 'folder'
              ? [
                  { name: 'nested', type: 'directory', path: 'folder/nested' },
                  { name: 'inside.txt', type: 'file', path: 'folder/inside.txt' },
                ]
              : [],
      };
    if (name === 'list_workspaces')
      return {
        workspaces: [
          {
            definition: { id: 'team', name: 'Team' },
            instances: [{ id: 'team-1', state: 'running' }],
          },
        ],
        default: { instanceId: 'collective-local', rootPath: '/', legacy: false },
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

it('lazily expands nested folders while keeping siblings visible and links inert', async () => {
  const wrapper = await view();
  expect(wrapper.text()).toContain('.note');
  expect(wrapper.text()).toContain('link');
  expect(wrapper.find('[data-test="entry-link"] button').exists()).toBe(false);
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  await flushPromises();
  expect(wrapper.get('[data-test="entry-folder"] button').attributes('aria-expanded')).toBe('true');
  expect(wrapper.find('[data-test="entry-.note"]').exists()).toBe(true);
  expect(wrapper.find('[data-test="entry-inside.txt"]').exists()).toBe(true);
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'file_list' && args.path === 'folder/nested',
    ),
  ).toBe(false);
  await wrapper.get('[data-test="entry-nested"] button').trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('Empty folder');
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  expect(wrapper.find('[data-test="entry-nested"]').exists()).toBe(false);
  expect(wrapper.get('[data-test="entry-folder"] button').attributes('aria-expanded')).toBe(
    'false',
  );
  expect(mocks.execute).toHaveBeenCalledWith('file_list', {
    mode: 'guarded',
    path: 'folder',
    rootId: 'root',
  });
  expect(wrapper.find('[data-test="create-file"]').exists()).toBe(false);
  wrapper.unmount();
});

it('passes the selected workspace to file tools', async () => {
  const wrapper = await view();
  const select = wrapper.get('[data-test="workspace-select"]');
  await select.setValue('team-1');
  await flushPromises();
  expect(
    mocks.execute.mock.calls.some(
      ([name, args]) => name === 'file_list' && args.workspace === 'team-1',
    ),
  ).toBe(true);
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

it('filters only expanded branches and clears the filter on session change', async () => {
  const wrapper = await view();
  const filter = wrapper.get('[aria-label="Filter tree"]');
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
  await filter.setValue('');
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  await flushPromises();
  const expandedCallCount = mocks.execute.mock.calls.length;
  await filter.setValue('inside');
  expect(names()).toEqual(['folder', 'inside.txt']);
  expect(mocks.execute.mock.calls.length).toBe(expandedCallCount);
  authToken.value = 'another-session';
  await flushPromises();
  expect((wrapper.get('[aria-label="Filter tree"]').element as HTMLInputElement).value).toBe('');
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

it('refreshes reachable expanded branches and forgets a removed subtree', async () => {
  const wrapper = await view();
  const folder = wrapper.get('[data-test="entry-folder"] button');
  await folder.trigger('click');
  await flushPromises();
  await wrapper.get('[data-test="entry-nested"] button').trigger('click');
  await flushPromises();
  const refresh = wrapper.findAll('button').find((button) => button.text() === 'Refresh')!;
  let before = mocks.execute.mock.calls.length;
  await refresh.trigger('click');
  await flushPromises();
  const pathsSince = () =>
    mocks.execute.mock.calls
      .slice(before)
      .filter(([name]) => name === 'file_list')
      .map(([, args]) => args.path);
  expect(pathsSince()).toEqual(['.', 'folder', 'folder/nested']);
  expect(folder.attributes('aria-expanded')).toBe('true');
  const previous = mocks.execute.getMockImplementation()!;
  mocks.execute.mockImplementation((name, args) =>
    name === 'file_list' && args.path === '.'
      ? Promise.resolve({ rootId: 'root', entries: [] })
      : previous(name, args),
  );
  before = mocks.execute.mock.calls.length;
  await refresh.trigger('click');
  await flushPromises();
  expect(pathsSince()).toEqual(['.']);
  expect(wrapper.find('[data-test="entry-folder"]').exists()).toBe(false);
  expect(wrapper.get('[aria-label="Folder path"]').text()).toBe('Workspace');
  wrapper.unmount();
});

it('does not apply late branch data over a newer refresh', async () => {
  const wrapper = await view();
  const previous = mocks.execute.getMockImplementation()!;
  let late!: (value: unknown) => void;
  mocks.execute.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        late = resolve;
      }),
  );
  await wrapper.get('[data-test="entry-folder"] button').trigger('click');
  expect(wrapper.text()).toContain('Loading…');
  mocks.execute.mockImplementation(previous);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Refresh')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.find('[data-test="entry-inside.txt"]').exists()).toBe(true);
  late({
    rootId: 'root',
    entries: [{ name: 'stale.txt', path: 'folder/stale.txt', type: 'file' }],
  });
  await flushPromises();
  expect(wrapper.find('[data-test="entry-stale.txt"]').exists()).toBe(false);
  expect(wrapper.find('[data-test="entry-inside.txt"]').exists()).toBe(true);
  wrapper.unmount();
});

const fileGrants = {
  file_list: 'auto',
  file_read: 'auto',
  file_write: 'auto',
  file_rename: 'auto',
};
const folderEntry = (path: string) => ({ name: path.split('/').at(-1), type: 'directory', path });
const textEntry = (path: string) => ({ name: path.split('/').at(-1), type: 'file', path });
const result = (...entries: unknown[]) => ({ rootId: 'root', entries });

it('refetches a move destination with only a pending listing', async () => {
  let inB = false;
  let completeFirst!: (value: unknown) => void;
  let bLoads = 0;
  mocks.execute.mockReset().mockImplementation((name, args) => {
    if (name === 'list_tools') return Promise.resolve({ callerPolicy: fileGrants });
    if (name === 'file_rename') {
      inB = true;
      return Promise.resolve({ moved: true });
    }
    if (args.path === '.')
      return Promise.resolve(
        result(folderEntry('A'), folderEntry('B'), ...(!inB ? [textEntry('note')] : [])),
      );
    if (args.path === 'B')
      return ++bLoads === 1
        ? new Promise((resolve) => {
            completeFirst = resolve;
          })
        : Promise.resolve(result(textEntry('B/note')));
    return Promise.resolve(result());
  });
  const files = useWorkspaceFiles();
  await files.verify();
  const first = files.toggleFolder('B');
  await files.toggleFolder('A');
  await files.move('note', 'B/note');
  expect(files.entriesAt('B')).toEqual([textEntry('B/note')]);
  completeFirst(result());
  await first;
  expect(files.entriesAt('B')).toEqual([textEntry('B/note')]);
});

it('keeps branch selection on temporary failure and relocates it on rename', async () => {
  let base = 'Docs';
  let fail = false;
  mocks.execute.mockReset().mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_rename') {
      base = 'Archive';
      return { moved: true };
    }
    if (name === 'file_write') return {};
    if (args.path === '.') return result(folderEntry(base));
    if (args.path === base) {
      if (fail) throw new Error('Temporary failure');
      return result(folderEntry(base + '/Guides'));
    }
    return result();
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.toggleFolder('Docs');
  await files.toggleFolder('Docs/Guides');
  fail = true;
  await files.verify();
  expect(files.directory.value).toBe('Docs/Guides');
  expect(files.expanded.value.has('Docs/Guides')).toBe(true);
  fail = false;
  await files.retryFolder('Docs');
  expect(files.entriesAt('Docs')).toEqual([folderEntry('Docs/Guides')]);
  await files.move('Docs', 'Archive');
  expect(files.directory.value).toBe('Archive/Guides');
  expect(files.expanded.value.has('Archive/Guides')).toBe(true);
  await files.create('wrong.txt', false, 'Docs/Guides');
  expect(mocks.execute.mock.calls.some(([name]) => name === 'file_write')).toBe(false);
  await files.create('right.txt', false, 'Archive/Guides');
  expect(mocks.execute).toHaveBeenCalledWith(
    'file_write',
    expect.objectContaining({ path: 'Archive/Guides/right.txt' }),
  );
});

it('reveals a moved selection under a collapsed destination and prunes it if it disappears', async () => {
  let location = 'Docs';
  mocks.execute.mockReset().mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_rename') {
      location = 'Archive/Docs';
      return { moved: true };
    }
    if (args.path === '.')
      return result(folderEntry('Archive'), ...(location === 'Docs' ? [folderEntry('Docs')] : []));
    if (args.path === 'Archive')
      return result(...(location === 'Archive/Docs' ? [folderEntry(location)] : []));
    if (args.path === location) return result(folderEntry(`${location}/Guides`));
    return result();
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.toggleFolder('Docs');
  await files.toggleFolder('Docs/Guides');
  await files.move('Docs', 'Archive/Docs');
  expect(files.directory.value).toBe('Archive/Docs/Guides');
  expect(files.expanded.value.has('Archive')).toBe(true);
  expect(files.entriesAt('Archive')).toEqual([folderEntry('Archive/Docs')]);
  location = '';
  await files.verify();
  expect(files.directory.value).toBe('Archive');
  expect(files.expanded.value.has('Archive/Docs/Guides')).toBe(false);
});

it('holds a save through transient grant failure and never restores after definitive revocation', async () => {
  let state: 'ready' | 'failed' | 'denied' = 'ready';
  let finish!: (value: unknown) => void;
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') {
      if (state === 'failed') throw new Error('Temporary failure');
      return { callerPolicy: state === 'ready' ? fileGrants : {} };
    }
    if (name === 'file_list') return { ...result(textEntry('note')), baselineCurrent: true };
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_write')
      return new Promise((resolve) => {
        finish = resolve;
      });
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.open('note');
  files.draft.value = 'first draft';
  const save = files.save();
  state = 'failed';
  await files.verify();
  finish({ revision: 'r2' });
  await save;
  expect(files.access.value).toBe('failed');
  expect(files.draft.value).toBe('first draft');
  expect(files.editor.value?.revision).toBe('r1');
  expect(files.busy.value).toBe(true);
  state = 'ready';
  await files.verify();
  expect(files.editor.value?.revision).toBe('r2');
  expect(files.busy.value).toBe(false);
  files.draft.value = 'second draft';
  const revokedSave = files.save();
  state = 'denied';
  await files.verify();
  finish({ revision: 'r3' });
  await revokedSave;
  expect(files.editor.value).toBeUndefined();
  expect(files.draft.value).toBe('');
});

it('resets an unknown browser-only mutation without retrying it', async () => {
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: { ...fileGrants, file_mkdir: 'auto' } };
    if (name === 'file_list') return result();
    if (name === 'file_mkdir') throw new Error('Lost response');
    throw new Error('Unexpected tool');
  });
  vi.stubGlobal('confirm', () => true);
  try {
    const files = useWorkspaceFiles();
    await files.verify();
    await files.create('maybe-created', true, '.');
    expect(files.unknown.value).toBe(true);
    expect(files.editor.value).toBeUndefined();
    await files.resetUnknown();
    expect(files.unknown.value).toBe(false);
    expect(files.canMutate('file_mkdir')).toBe(true);
    expect(mocks.execute.mock.calls.filter(([name]) => name === 'file_mkdir')).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('purges a cached workspace when the root listing becomes scoped out', async () => {
  let denied = false;
  let deny!: (reason: Error) => void;
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_list') {
      if (denied)
        return new Promise((_resolve, reject) => {
          deny = reject;
        });
      return result(textEntry('note'));
    }
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.open('note');
  files.draft.value = 'unsaved';
  denied = true;
  const pending = files.verify();
  await flushPromises();
  expect(files.access.value).toBe('pending');
  expect(files.canSave.value).toBe(false);
  deny(Object.assign(new Error('Scope no longer permits the root'), { code: 'policy' }));
  await pending;
  expect(files.access.value).toBe('denied');
  expect(files.rootId.value).toBeUndefined();
  expect(files.entriesAt('.')).toEqual([]);
  expect(files.editor.value).toBeUndefined();
  expect(files.draft.value).toBe('');
});

it('relocates an open file and invalidates its revision after a move', async () => {
  mocks.execute.mockReset().mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_list') {
      if (args.path === '.') return result(folderEntry('folder'));
      if (args.path === 'folder') return result(textEntry('folder/note'));
      return result();
    }
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_rename') return { moved: true };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.toggleFolder('folder');
  await files.open('folder/note');
  files.draft.value = 'draft';
  await files.move('folder/note', 'folder/renamed');
  expect(files.editor.value?.path).toBe('folder/renamed');
  expect(files.editor.value?.revision).toBeUndefined();
  expect(files.draft.value).toBe('draft');
  expect(files.canSave.value).toBe(false);
});

it('relocates an open file when its parent moves and keeps the draft', async () => {
  mocks.execute.mockReset().mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_list') {
      if (args.path === '.') return result(folderEntry('folder'));
      if (args.path === 'folder') return result(textEntry('folder/note'));
      return result();
    }
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_rename') return { moved: true };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.toggleFolder('folder');
  await files.open('folder/note');
  files.draft.value = 'draft';
  await files.move('folder', 'moved');
  expect(files.editor.value?.path).toBe('moved/note');
  expect(files.editor.value?.revision).toBeUndefined();
  expect(files.draft.value).toBe('draft');
  expect(files.canSave.value).toBe(false);
});

it('marks a dirty draft stale when the watched baseline is missing', async () => {
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_list') return result(textEntry('note'));
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.open('note');
  files.draft.value = 'draft';
  await files.verify();
  expect(files.editor.value?.revision).toBeUndefined();
  expect(files.draft.value).toBe('draft');
  expect(files.canSave.value).toBe(false);
});

it('keeps the editor and cache on a same-path move no-op', async () => {
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: fileGrants };
    if (name === 'file_list') return result(textEntry('note'));
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_rename') return { moved: false };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.open('note');
  files.draft.value = 'draft';
  const before = mocks.execute.mock.calls.filter(([name]) => name === 'file_list').length;
  await files.move('note', 'note');
  expect(files.editor.value?.path).toBe('note');
  expect(files.editor.value?.revision).toBe('r1');
  expect(files.draft.value).toBe('draft');
  expect(mocks.execute.mock.calls.filter(([name]) => name === 'file_list').length).toBe(before);
});

it('clears the buffer only after a successful delete', async () => {
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: { ...fileGrants, file_delete: 'auto' } };
    if (name === 'file_list') return result(textEntry('note'));
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_delete') return { path: 'note' };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.open('note');
  await files.remove('note', 'token', false);
  expect(files.editor.value).toBeUndefined();
  expect(files.draft.value).toBe('');
});

it('retains a dirty buffer and awaits the parent refresh after a delete conflict', async () => {
  let listCalls = 0;
  let resolveRefresh!: (value: unknown) => void;
  mocks.execute.mockReset().mockImplementation(async (name) => {
    if (name === 'list_tools') return { callerPolicy: { ...fileGrants, file_delete: 'auto' } };
    if (name === 'file_list') {
      listCalls += 1;
      if (listCalls === 1)
        return result({ name: 'note', type: 'file', path: 'note', deleteToken: 'stale' });
      return new Promise((resolve) => {
        resolveRefresh = resolve;
      });
    }
    if (name === 'file_read')
      return { rootId: 'root', revision: 'r1', text: 'original', bom: false, eol: 'lf' };
    if (name === 'file_delete')
      throw Object.assign(new Error('The entry changed'), { code: 'conflict' });
    throw new Error('Unexpected tool');
  });
  vi.stubGlobal('confirm', () => true);
  try {
    const files = useWorkspaceFiles();
    await files.verify();
    await files.open('note');
    files.draft.value = 'draft';
    const pending = files.remove('note', 'stale', false)!;
    await flushPromises();
    expect(resolveRefresh).toBeDefined();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await flushPromises();
    expect(settled).toBe(false);
    resolveRefresh(result({ name: 'note', type: 'file', path: 'note', deleteToken: 'fresh' }));
    await pending;
    expect(files.editor.value?.path).toBe('note');
    expect(files.draft.value).toBe('draft');
    expect(files.error.value).toContain('changed');
    expect(files.entriesAt('.')[0]?.deleteToken).toBe('fresh');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('navigates to the parent after deleting the current directory', async () => {
  mocks.execute.mockReset().mockImplementation(async (name, args) => {
    if (name === 'list_tools') return { callerPolicy: { ...fileGrants, file_delete: 'auto' } };
    if (name === 'file_list') {
      if (args.path === '.')
        return {
          rootId: 'root',
          entries: [{ name: 'folder', type: 'directory', path: 'folder', deleteToken: 't' }],
        };
      return { rootId: 'root', entries: [] };
    }
    if (name === 'file_delete') return { path: 'folder' };
    throw new Error('Unexpected tool');
  });
  const files = useWorkspaceFiles();
  await files.verify();
  await files.toggleFolder('folder');
  expect(files.directory.value).toBe('folder');
  await files.remove('folder', 't', true);
  expect(files.directory.value).toBe('.');
});

it('finds text in an unsaved draft', async () => {
  const wrapper = await view({ file_list: 'auto', file_read: 'auto', file_write: 'auto' });
  await wrapper.get('[data-test="entry-.note"] button').trigger('click');
  await flushPromises();
  await wrapper.get('textarea').setValue('one\nchanged\n');
  await wrapper.get('[data-test="find"]').setValue('changed');
  await wrapper
    .get('[data-test="find-next"]')
    .element.closest('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(wrapper.get('textarea').element.selectionStart).toBe(4);
  expect(wrapper.get('textarea').element.selectionEnd).toBe(11);
  wrapper.unmount();
});

it('renders injective ASCII escapes for unusual delete labels', () => {
  expect(displayFilePath('a b')).toBe('"a\\u{20}b"');
  expect(displayFilePath('a\\u{20}b')).toBe('"a\\\\u{20}b"');
  expect(displayFilePath('line\nbreak')).toBe('"line\\u{a}break"');
  expect(displayFilePath('a\u202eb')).toBe('"a\\u{202e}b"');
  expect(displayFilePath('quote"')).toBe('"quote\\""');
  expect(displayFilePath('é')).toBe('"\\u{e9}"');
  expect(new Set(['a b', 'a\\u{20}b', 'line\nbreak', 'a\u202eb']).size).toBe(4);
});
