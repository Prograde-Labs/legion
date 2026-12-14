import { computed, ref } from 'vue';
import { parentPath, under } from './workspace-file-paths.js';
import { useLegionApi } from './useLegionApi.js';
import { useToolAccess } from './useToolAccess.js';

export type FileEntry = {
  name: string;
  type: 'file' | 'directory' | 'other';
  path?: string;
  deleteToken?: string;
};
type Listing = { entries: FileEntry[]; rootId: string; baselineCurrent?: boolean };
type Exact = { text: string; rootId: string; revision: string; bom: boolean; eol: 'lf' | 'crlf' };
type BufferState = Omit<Exact, 'revision' | 'rootId'> & {
  path: string;
  revision?: string;
  saved: string;
};
type Moved = { moved: boolean };
export function useWorkspaceFiles(options: { workspaceId?: string; managed?: boolean } = {}) {
  const { execute } = useLegionApi();
  const toolAccess = useToolAccess();
  const grants = ref<Record<string, string>>({});
  const access = ref<'pending' | 'failed' | 'denied' | 'ready'>('pending');
  const workspace = ref(options.workspaceId);
  const workspaces = ref<Array<{ id: string; name: string; state?: string }>>([]);

  function call<T>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    return execute<T>(tool, {
      ...args,
      ...(workspace.value ? { workspace: workspace.value } : {}),
    });
  }

  async function loadWorkspaces(): Promise<void> {
    try {
      const data = await execute<{
        workspaces?: Array<{
          definition: { id: string; name: string };
          instances?: Array<{ id: string; state: string }>;
        }>;
      }>('list_workspaces');
      const options: Array<{ id: string; name: string; state?: string }> = [];
      for (const entry of data.workspaces ?? []) {
        for (const instance of entry.instances ?? []) {
          options.push({
            id: instance.id,
            name: `${entry.definition.name} (${instance.state})`,
            state: instance.state,
          });
        }
      }
      workspaces.value = options;
    } catch {
      workspaces.value = [];
    }
  }
  const rootId = ref<string>();
  const directory = ref('.');
  const listings = ref(new Map<string, FileEntry[]>());
  const expanded = ref(new Set<string>());
  const pendingListings = ref(new Map<string, symbol>());
  const folderErrors = ref(new Map<string, string>());
  const entriesAt = (path: string) => listings.value.get(path) ?? [];
  const listing = computed(() => pendingListings.value.has('.'));
  const editor = ref<BufferState>();
  const draft = ref('');
  const error = ref('');
  const notice = ref('');
  const busy = ref(false);
  const opening = ref(false);
  const unknown = ref(false);
  const recovering = ref(false);
  const unavailable = ref(false);
  const dirty = computed(() => !!editor.value && editor.value.saved !== draft.value);
  const can = (name: string) => access.value === 'ready' && grants.value[name] === 'auto';
  const canMutate = (name: string) =>
    !!rootId.value && !recovering.value && !unknown.value && can(name);
  const canSave = computed(
    () => canMutate('file_write') && !!editor.value?.revision && !opening.value,
  );
  let epoch = 0,
    accessRequest = 0,
    openRequest = 0,
    editorVersion = 0;
  let held: (() => Promise<void>) | undefined;
  const listingVersions = new Map<string, symbol>();

  function clearEditor() {
    ++editorVersion;
    ++openRequest;
    opening.value = false;
    editor.value = undefined;
    draft.value = '';
  }
  function clearWorkspace() {
    epoch++;
    openRequest++;
    listingVersions.clear();
    held = undefined;
    rootId.value = undefined;
    directory.value = '.';
    listings.value.clear();
    expanded.value.clear();
    pendingListings.value.clear();
    folderErrors.value.clear();
    clearEditor();
    busy.value = false;
    unknown.value = false;
    recovering.value = false;
    unavailable.value = false;
  }
  function setWorkspace(id?: string): void {
    if (id === workspace.value) return;
    workspace.value = id;
    clearWorkspace();
    access.value = 'pending';
    void verify();
  }
  function closeSession() {
    ++accessRequest;
    clearWorkspace();
    access.value = 'pending';
    grants.value = {};
  }
  function report(err: unknown, fallback: string) {
    error.value = err instanceof Error ? err.message : fallback;
  }
  function errorCode(err: unknown) {
    return (err as { code?: string } | undefined)?.code;
  }
  function discardAllowed() {
    return (
      !dirty.value ||
      window.confirm('Discard your unsaved changes? Copy your draft first if you want to keep it.')
    );
  }
  function invalidateOpen() {
    ++openRequest;
    opening.value = false;
  }
  function invalidate(path: string, subtree: boolean) {
    for (const key of new Set([...listings.value.keys(), ...listingVersions.keys()])) {
      if (key === path || (subtree && under(key, path))) {
        listings.value.delete(key);
        listingVersions.delete(key);
        pendingListings.value.delete(key);
        folderErrors.value.delete(key);
      }
    }
  }
  function markStale() {
    if (editor.value) editor.value.revision = undefined;
  }

  async function list(path: string, bootstrap = false) {
    if (!bootstrap && (!can('file_list') || !can('file_read'))) return false;
    const version = Symbol();
    listingVersions.set(path, version);
    pendingListings.value.set(path, version);
    folderErrors.value.delete(path);
    const context = epoch;
    const verification = accessRequest;
    const watched =
      editor.value?.revision && parentPath(editor.value.path) === path
        ? { path: editor.value.path, revision: editor.value.revision, generation: editorVersion }
        : undefined;
    const sameWatch = () =>
      watched &&
      watched.generation === editorVersion &&
      editor.value?.path === watched.path &&
      editor.value.revision === watched.revision;
    const current = () =>
      context === epoch &&
      verification === accessRequest &&
      listingVersions.get(path) === version &&
      access.value === (bootstrap ? 'pending' : 'ready');
    try {
      const result = await call<Listing>('file_list', {
        mode: 'guarded',
        path,
        ...(!bootstrap && rootId.value ? { rootId: rootId.value } : {}),
        ...(watched ? { watchedPath: watched.path, baseline: watched.revision } : {}),
      });
      if (!current()) return false;
      if (!result.rootId || !Array.isArray(result.entries))
        throw new Error('The guarded workspace did not return a usable listing.');
      if (rootId.value && rootId.value !== result.rootId) {
        const hadDraft = dirty.value;
        clearWorkspace();
        if (hadDraft) notice.value = 'The workspace changed. The previous draft was discarded.';
        if (path !== '.') {
          await verify();
          return false;
        }
      }
      rootId.value = result.rootId;
      listings.value.set(path, result.entries);
      unavailable.value = false;
      if (
        sameWatch() &&
        (result.baselineCurrent !== true ||
          !result.entries.some((entry) => entry.path === watched!.path))
      )
        markStale();
      return true;
    } catch (err) {
      if (!current()) return false;
      const code = errorCode(err);
      if (bootstrap && code === 'policy') {
        denyWorkspace();
        return false;
      }
      if (sameWatch() && (code === 'missing' || code === 'not_directory')) markStale();
      if (bootstrap && code === 'workspace_unavailable') unavailable.value = true;
      else if (!rootId.value) unavailable.value = true;
      else if (bootstrap) access.value = 'failed';
      if (path !== '.') {
        listings.value.delete(path);
        folderErrors.value.set(path, err instanceof Error ? err.message : 'Could not load folder.');
      }
      report(err, 'Could not load folder.');
      return false;
    } finally {
      if (pendingListings.value.get(path) === version) pendingListings.value.delete(path);
      if (listingVersions.get(path) === version) listingVersions.delete(path);
    }
  }

  function denyWorkspace() {
    const hadDraft = dirty.value;
    clearWorkspace();
    access.value = 'denied';
    notice.value = hadDraft ? 'Files access was removed. Your draft was discarded.' : '';
  }

  async function verify() {
    const request = ++accessRequest;
    invalidateOpen();
    access.value = 'pending';
    try {
      // Refresh the shared access store so the shell navigation stays in sync.
      await toolAccess.refresh();
      if (request !== accessRequest) return;
      grants.value = { ...toolAccess.access.value };
      if (grants.value.file_list !== 'auto' || grants.value.file_read !== 'auto') {
        denyWorkspace();
        return;
      }
      error.value = '';
      if (!options.managed) await loadWorkspaces();
      if (request !== accessRequest) return;
      const before = rootId.value;
      const opened = await list('.', true);
      if (request !== accessRequest || access.value !== 'pending') return;
      access.value = 'ready';
      if (!opened) return;
      if ((!before || before === rootId.value) && held) {
        const effect = held;
        held = undefined;
        await effect();
      }
      if (request !== accessRequest || access.value !== 'ready') return;
      const watchedParent = editor.value && parentPath(editor.value.path);
      const refreshable = [...expanded.value].sort(
        (a, b) => a.split('/').length - b.split('/').length,
      );
      let currentOk = directory.value === '.';
      let watchedChecked = false;
      for (const path of refreshable) {
        if (request !== accessRequest || access.value !== 'ready') return;
        if (
          !expanded.value.has(path) ||
          [...folderErrors.value.keys()].some((folder) => under(path, folder) && path !== folder)
        )
          continue;
        if (
          !entriesAt(parentPath(path)).some(
            (entry) => entry.path === path && entry.type === 'directory',
          )
        ) {
          collapse(path);
          invalidate(path, true);
          continue;
        }
        const ok = await list(path);
        if (path === watchedParent) watchedChecked = true;
        if (path === directory.value) currentOk = ok;
      }
      if (request !== accessRequest || access.value !== 'ready') return;
      if (watchedParent && watchedParent !== '.' && !watchedChecked) await list(watchedParent);
      if (request === accessRequest && recovering.value && (currentOk || directory.value === '.'))
        recovering.value = false;
    } catch {
      if (request !== accessRequest) return;
      access.value = 'failed';
    }
  }

  async function open(path: string, force = false) {
    if (
      !can('file_read') ||
      !rootId.value ||
      busy.value ||
      (!force &&
        !entriesAt(parentPath(path)).some(
          (entry) => entry.path === path && entry.type === 'file',
        )) ||
      !discardAllowed()
    )
      return;
    clearEditor();
    const request = ++openRequest;
    const context = epoch;
    const originalRoot = rootId.value;
    opening.value = true;
    error.value = '';
    try {
      const data = await call<Exact>('file_read', { path, mode: 'exact', rootId: originalRoot });
      if (context !== epoch || request !== openRequest || !can('file_read')) return;
      if (data.rootId !== originalRoot) throw new Error('The workspace changed. Refresh Files.');
      editor.value = { ...data, path, saved: data.text };
      draft.value = data.text;
    } catch (err) {
      if (context === epoch && request === openRequest) report(err, 'Could not open the file.');
    } finally {
      if (request === openRequest) opening.value = false;
    }
  }

  function collapse(path: string) {
    for (const branch of expanded.value) if (under(branch, path)) expanded.value.delete(branch);
    if (under(directory.value, path)) directory.value = parentPath(path);
  }
  function selectFolder(path: string) {
    if (!busy.value) directory.value = path;
  }
  async function toggleFolder(path: string) {
    if (!rootId.value || busy.value || !can('file_list')) return;
    if (expanded.value.has(path)) {
      collapse(path);
      return;
    }
    if (
      !entriesAt(parentPath(path)).some(
        (entry) => entry.path === path && entry.type === 'directory',
      )
    )
      return;
    expanded.value.add(path);
    directory.value = path;
    error.value = '';
    await list(path);
  }
  async function retryFolder(path: string) {
    if (!busy.value && expanded.value.has(path)) {
      error.value = '';
      await verify();
    }
  }
  async function refetch(paths: string[]) {
    const context = epoch;
    const request = accessRequest;
    for (const path of new Set(paths)) {
      if (context !== epoch || request !== accessRequest) return;
      await list(path);
    }
  }
  async function refreshChange(path: string, subtree = false) {
    const parent = parentPath(path);
    const loaded = listings.value.has(parent);
    invalidate(parent, false);
    if (subtree) {
      collapse(path);
      invalidate(path, true);
    }
    await refetch([...(loaded ? [parent] : []), directory.value]);
  }
  async function mutate<T>(
    tool: string,
    args: Record<string, unknown>,
    apply: (result: T) => Promise<void>,
    onFailure?: (code?: string) => Promise<void> | void,
  ) {
    if (!canMutate(tool) || busy.value) return;
    invalidateOpen();
    const context = epoch;
    busy.value = true;
    error.value = '';
    let effect: () => Promise<void>;
    try {
      const result = await call<T>(tool, args);
      effect = async () => {
        try {
          await apply(result);
        } catch {
          unknown.value = true;
          error.value = 'The change may have completed. Check Files before retrying.';
        }
      };
    } catch (err) {
      effect = async () => {
        const code = errorCode(err);
        if (!code || code === 'outcome_unknown') unknown.value = true;
        await onFailure?.(code);
        report(err, 'The change may have completed. Check Files before retrying.');
        if (code === 'policy' || code === 'workspace_changed' || code === 'workspace_unavailable')
          void verify();
      };
    }
    if (context !== epoch) return;
    const settle = async () => {
      try {
        await effect();
      } finally {
        if (context === epoch) busy.value = false;
      }
    };
    if (access.value !== 'ready') held = settle;
    else await settle();
  }

  async function save() {
    const current = editor.value;
    const revision = current?.revision;
    if (!current || !revision || !canSave.value || !dirty.value) return;
    const submitted = draft.value.replace(/\r\n?/g, '\n');
    if (
      submitted.includes('\0') ||
      submitted.startsWith('\ufeff') ||
      new TextDecoder().decode(new TextEncoder().encode(submitted)) !== submitted
    ) {
      error.value = 'Use valid UTF-8 text without NUL or a leading byte-order mark.';
      return;
    }
    const content =
      (current.bom ? '\ufeff' : '') +
      (current.eol === 'crlf' ? submitted.replaceAll('\n', '\r\n') : submitted);
    if (new TextEncoder().encode(content).length > 1024 * 1024) {
      error.value = 'The file exceeds 1 MiB.';
      return;
    }
    await mutate<{ revision?: string }>(
      'file_write',
      { path: current.path, rootId: rootId.value, mode: 'conditional', revision, content },
      async (result) => {
        if (!result?.revision) throw new Error('Missing save revision');
        editorVersion++;
        editor.value = {
          ...current,
          revision: result.revision,
          saved: submitted,
          eol: submitted.includes('\n') ? current.eol : 'lf',
        };
        draft.value = submitted;
        notice.value = 'File saved.';
        await refreshChange(current.path);
      },
      (code) => {
        if (code === 'conflict') markStale();
      },
    );
  }

  function create(name: string, folder: boolean, target: string) {
    if (target !== directory.value) return;
    if (!name || name.includes('/') || name === '.' || name === '..') {
      error.value = 'Enter a single file or folder name.';
      return;
    }
    const path = target === '.' ? name : `${target}/${name}`;
    return mutate(
      folder ? 'file_mkdir' : 'file_write',
      { path, rootId: rootId.value, ...(!folder ? { mode: 'create', content: '' } : {}) },
      async () => {
        notice.value = folder ? 'Folder created.' : 'File created.';
        await refreshChange(path);
      },
    );
  }
  function move(path: string, destination: string) {
    return mutate<Moved>(
      'file_rename',
      { path, destination, rootId: rootId.value },
      async (result) => {
        if (typeof result?.moved !== 'boolean') throw new Error('Missing move status');
        if (!result.moved) return;
        const parents = [parentPath(path), parentPath(destination)];
        const loaded = parents.filter(
          (key) =>
            listings.value.has(key) || expanded.value.has(key) || pendingListings.value.has(key),
        );
        const relocated = [...expanded.value].filter((key) => under(key, path));
        const relocate = (key: string) => destination + key.slice(path.length);
        const selected = directory.value;
        for (const key of parents) invalidate(key, false);
        invalidate(path, true);
        invalidate(destination, true);
        if (editor.value && under(editor.value.path, path)) {
          editor.value.path = destination + editor.value.path.slice(path.length);
          markStale();
        }
        collapse(path);
        const destinations = relocated.map(relocate);
        if (under(selected, path)) {
          directory.value = relocate(selected);
          // Keep the selected directory reachable even when moved into a collapsed branch.
          for (let folder = directory.value; folder !== '.'; folder = parentPath(folder)) {
            expanded.value.add(folder);
            destinations.push(folder);
          }
        }
        if (parentPath(destination) === '.' || expanded.value.has(parentPath(destination))) {
          for (const key of destinations) expanded.value.add(key);
        }
        notice.value = 'Entry moved.';
        const paths = [
          ...loaded,
          ...destinations.filter((key) => expanded.value.has(key)),
          directory.value,
        ];
        await refetch(
          paths.sort(
            (a, b) => (a === '.' ? 0 : a.split('/').length) - (b === '.' ? 0 : b.split('/').length),
          ),
        );
      },
    );
  }
  function remove(path: string, deleteToken: string, folder: boolean) {
    if (editor.value && under(editor.value.path, path) && !discardAllowed()) return;
    return mutate(
      'file_delete',
      { path, deleteToken, rootId: rootId.value },
      async () => {
        if (editor.value && under(editor.value.path, path)) clearEditor();
        if (under(directory.value, path)) directory.value = parentPath(path);
        notice.value = 'Entry deleted.';
        await refreshChange(path, folder);
      },
      async (code) => {
        if (code === 'conflict') await refreshChange(path);
      },
    );
  }
  async function resetUnknown() {
    if (
      !window.confirm('The previous change may still complete. Reset Files without retrying it?') ||
      !discardAllowed()
    )
      return;
    clearWorkspace();
    recovering.value = true;
    await verify();
  }
  return {
    access,
    workspace,
    workspaces,
    setWorkspace,
    loadWorkspaces,
    rootId,
    directory,
    editor,
    draft,
    error,
    notice,
    busy,
    opening,
    listing,
    unknown,
    recovering,
    unavailable,
    dirty,
    entriesAt,
    expanded,
    pendingListings,
    folderErrors,
    canMutate,
    canSave,
    closeSession,
    verify,
    open,
    toggleFolder,
    selectFolder,
    retryFolder,
    save,
    create,
    move,
    remove,
    resetUnknown,
    discardAllowed,
  };
}
