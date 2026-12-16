<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';
import { displayFilePath } from '../composables/workspace-file-paths.js';
import { useWorkspaceFiles, type FileEntry } from '../composables/useWorkspaceFiles.js';
import { icons } from './files-icons.js';

const auth = useAuth();
const props = defineProps<{ managed?: boolean; workspaceId?: string }>();
const files = useWorkspaceFiles(props);
const {
  access,
  workspace,
  workspaces,
  setWorkspace,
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
  canSave,
} = files;
const filter = ref('');
type TreeRow =
  | { kind: 'entry'; key: string; entry: FileEntry; depth: number }
  | { kind: 'state'; key: string; path: string; label: string; retry: boolean; depth: number };
const treeRows = computed(() => {
  const escaped = filter.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = escaped ? new RegExp(escaped, 'iu') : undefined;
  const rows: TreeRow[] = [];
  function addFolder(path: string, depth: number, showAll: boolean) {
    const entries = entriesAt(path);
    entries.forEach((entry, index) => {
      const key = entry.path ? `entry:${entry.path}` : `other:${path}:${index}`;
      const row: TreeRow = { kind: 'entry', key, entry, depth };
      const ownMatch = showAll || !matches || matches.test(entry.name);
      const start = rows.length;
      rows.push(row);
      if (entry.type === 'directory' && entry.path && expanded.value.has(entry.path)) {
        addFolder(entry.path, depth + 1, ownMatch);
        const pending = pendingListings.value.has(entry.path);
        const failed = folderErrors.value.has(entry.path);
        if (ownMatch && (pending || failed || !entriesAt(entry.path).length)) {
          rows.push({
            kind: 'state',
            key: `state:${entry.path}`,
            path: entry.path,
            depth: depth + 1,
            label: pending ? 'Loading…' : failed ? 'Could not load folder' : 'Empty folder',
            retry: failed,
          });
        }
      }
      if (!ownMatch && rows.length === start + 1) rows.pop();
    });
  }
  addFolder('.', 0, false);
  return rows;
});
const crumbs = computed(() => {
  const parts = directory.value === '.' ? [] : directory.value.split('/');
  return [
    { label: 'Workspace', path: '.' },
    ...parts.map((label, i) => ({ label, path: parts.slice(0, i + 1).join('/') })),
  ];
});
const editorName = computed(() => editor.value?.path.split('/').at(-1));
const editorParent = computed(() => editor.value?.path.split('/').slice(0, -1).join('/'));
watch([rootId, auth.getToken], () => {
  filter.value = '';
});
watch(
  () => editor.value?.path,
  () => {
    find.value = '';
    findResult.value = '';
  },
);
const textArea = ref<HTMLTextAreaElement>();
const find = ref('');
const findResult = ref('');
const action = ref<{
  kind: 'file' | 'folder' | 'move' | 'delete';
  entry?: FileEntry;
  target: string;
}>();
const input = ref('');
const dialog = ref<HTMLDialogElement>();
watch(
  dialog,
  (element) => {
    if (element && !element.open) element.showModal();
  },
  { flush: 'post' },
);
const focusRefresh = () => {
  if (!action.value) void files.verify();
};
function beforeUnload(event: BeforeUnloadEvent) {
  if (dirty.value || unknown.value || busy.value) {
    event.preventDefault();
    event.returnValue = '';
  }
}
onMounted(() => {
  void files.verify();
  window.addEventListener('focus', focusRefresh);
  window.addEventListener('beforeunload', beforeUnload);
});
onBeforeUnmount(() => {
  files.closeSession();
  window.removeEventListener('focus', focusRefresh);
  window.removeEventListener('beforeunload', beforeUnload);
});
watch(auth.getToken, () => {
  action.value = undefined;
  files.closeSession();
  if (auth.getToken()) void files.verify();
});
watch([access, rootId], ([next, root], [, previous]) => {
  if (next !== 'ready' || root !== previous) action.value = undefined;
});
function canLeave() {
  if (!auth.getToken()) return true;
  if (
    (unknown.value || busy.value) &&
    !window.confirm('A previous change may still complete. Leave Files?')
  )
    return false;
  return files.discardAllowed();
}
onBeforeRouteLeave(canLeave);
defineExpose({ canLeave });
function findNext() {
  const area = textArea.value;
  if (!area || !find.value) return;
  let index = draft.value.indexOf(find.value, area.selectionEnd);
  if (index < 0) index = draft.value.indexOf(find.value);
  if (index < 0) {
    findResult.value = 'No match';
    return;
  }
  findResult.value = `Match at character ${index + 1}`;
  area.focus();
  area.setSelectionRange(index, index + find.value.length);
}
function prompt(kind: 'file' | 'folder' | 'move' | 'delete', entry?: FileEntry) {
  input.value = kind === 'move' ? (entry?.path ?? '') : '';
  action.value = { kind, target: directory.value, ...(entry ? { entry: { ...entry } } : {}) };
}
function dismissDialog() {
  dialog.value?.close();
  action.value = undefined;
}
watch(directory, () => {
  if (action.value?.kind === 'folder' || action.value?.kind === 'file') dismissDialog();
});
function confirm() {
  const request = action.value;
  if (!request || busy.value || access.value !== 'ready') return;
  dismissDialog();
  if (request.kind === 'delete' && request.entry?.path && request.entry.deleteToken)
    void files.remove(
      request.entry.path,
      request.entry.deleteToken,
      request.entry.type === 'directory',
    );
  else if (request.kind === 'move' && request.entry?.path)
    void files.move(request.entry.path, input.value);
  else if (request.kind === 'file' || request.kind === 'folder')
    void files.create(input.value, request.kind === 'folder', request.target);
}
</script>

<template>
  <div class="files-page">
    <div class="files-body">
      <p v-if="notice" role="status" class="message success">
        <span class="status-dot" />{{ notice }}
      </p>
      <div v-if="access === 'pending'" class="route-state" role="status">
        Checking Files access…
      </div>
      <div v-else-if="access === 'denied'" class="route-state" role="alert">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.lock" /></svg>
        <h2>Access required</h2>
        <p>Files requires direct permission to list and read files.</p>
      </div>
      <div v-else-if="access === 'failed'" class="route-state" role="alert">
        <h2>Could not verify Files access.</h2>
        <button class="file-button" @click="files.verify()">Retry</button>
      </div>
      <div
        v-else-if="unavailable || !rootId"
        class="route-state"
        :role="unavailable ? 'alert' : 'status'"
      >
        <template v-if="unavailable">
          <h2>Workspace unavailable</h2>
          <p>
            Files is unavailable for this workspace. Ask your administrator to verify guarded file
            setup.
          </p>
          <p v-if="error">{{ error }}</p>
          <button class="file-button" @click="files.verify()">Retry</button>
        </template>
        <template v-else>Loading workspace…</template>
      </div>
      <template v-else>
        <div v-if="unknown || recovering" class="message warning" role="alert">
          <p>
            {{
              unknown
                ? 'A change may have completed. Files will not retry it. Copy any unsaved text before resetting.'
                : 'Refresh Files to finish resetting.'
            }}
          </p>
          <button v-if="unknown" class="file-button" @click="files.resetUnknown()">
            Reset Files
          </button>
          <button v-else class="file-button" @click="files.verify()">Retry refresh</button>
        </div>
        <p v-if="error" role="alert" class="message warning">{{ error }}</p>
        <div class="files-frame">
          <aside class="explorer" aria-label="Workspace browser">
            <div class="explorer-head">
              <div class="pane-title">
                <h2>Explorer</h2>
                <button
                  v-if="access === 'ready' && rootId"
                  class="file-button explorer-refresh"
                  :disabled="busy"
                  @click="files.verify()"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.refresh" /></svg>
                  Refresh
                </button>
              </div>
              <nav class="breadcrumbs" aria-label="Folder path">
                <ol>
                  <li v-for="(crumb, index) in crumbs" :key="crumb.path">
                    <svg v-if="index" viewBox="0 0 24 24" aria-hidden="true">
                      <path :d="icons.chevron" />
                    </svg>
                    <svg v-else viewBox="0 0 24 24" class="root-icon" aria-hidden="true">
                      <path :d="icons.folder" />
                    </svg>
                    <span
                      v-if="index === crumbs.length - 1"
                      aria-current="location"
                      :title="crumb.label"
                      >{{ crumb.label }}</span
                    >
                    <button
                      v-else
                      type="button"
                      :title="crumb.label"
                      :disabled="busy"
                      @click="files.selectFolder(crumb.path)"
                    >
                      {{ crumb.label }}
                    </button>
                  </li>
                </ol>
              </nav>
              <label class="filter-field">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.search" /></svg>
                <input
                  v-model="filter"
                  type="search"
                  placeholder="Filter visible tree…"
                  aria-label="Filter tree"
                />
              </label>
              <label v-if="!managed" class="text-xs text-muted">
                Workspace
                <select
                  data-test="workspace-select"
                  class="ml-2 rounded border border-line bg-surface px-2 py-1 text-sm"
                  :value="workspace ?? ''"
                  @change="setWorkspace(($event.target as HTMLSelectElement).value || undefined)"
                >
                  <option value="">Default</option>
                  <option v-for="option in workspaces" :key="option.id" :value="option.id">
                    {{ option.name }}
                  </option>
                </select>
              </label>
              <div
                v-if="files.canMutate('file_write') || files.canMutate('file_mkdir')"
                class="create-actions"
              >
                <button
                  v-if="files.canMutate('file_write')"
                  data-test="create-file"
                  class="file-button"
                  :disabled="busy"
                  @click="prompt('file')"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.add" /></svg> New file
                </button>
                <button
                  v-if="files.canMutate('file_mkdir')"
                  data-test="create-folder"
                  class="file-button"
                  :disabled="busy"
                  @click="prompt('folder')"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.add" /></svg> New
                  folder
                </button>
              </div>
            </div>
            <div class="file-list" :aria-busy="listing">
              <p v-if="listing" role="status" class="list-state">Loading workspace…</p>
              <p v-else-if="filter && !treeRows.length" class="list-state" role="status">
                No matching entries
              </p>
              <p v-else-if="!treeRows.length" class="list-state">No files yet</p>
              <ul aria-label="Workspace files">
                <li
                  v-for="row in treeRows"
                  :key="row.key"
                  :style="{ '--depth': Math.min(row.depth, 11) }"
                >
                  <div v-if="row.kind === 'state'" class="branch-state">
                    <span role="status">{{ row.label }}</span>
                    <button
                      v-if="row.retry"
                      class="file-button"
                      :disabled="busy"
                      @click="files.retryFolder(row.path)"
                    >
                      Retry
                    </button>
                  </div>
                  <div
                    v-else
                    :data-test="`entry-${row.entry.name}`"
                    class="entry-row"
                    :class="{
                      selected: row.entry.path && row.entry.path === editor?.path,
                    }"
                  >
                    <component
                      :is="row.entry.path ? 'button' : 'span'"
                      class="entry-name"
                      :title="row.entry.name"
                      :disabled="row.entry.path ? busy : undefined"
                      :aria-current="
                        row.entry.path === directory
                          ? 'location'
                          : row.entry.path && row.entry.path === editor?.path
                            ? 'true'
                            : undefined
                      "
                      :aria-expanded="
                        row.entry.type === 'directory' && row.entry.path
                          ? expanded.has(row.entry.path)
                          : undefined
                      "
                      @click="
                        row.entry.path &&
                        (row.entry.type === 'directory'
                          ? files.toggleFolder(row.entry.path)
                          : files.open(row.entry.path))
                      "
                    >
                      <span class="tree-caret" aria-hidden="true">
                        <svg
                          v-if="row.entry.type === 'directory' && row.entry.path"
                          viewBox="0 0 24 24"
                        >
                          <path :d="expanded.has(row.entry.path) ? icons.down : icons.chevron" />
                        </svg>
                      </span>
                      <span class="entry-icon" :class="row.entry.type"
                        ><svg viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            :d="
                              row.entry.type === 'directory'
                                ? icons.folder
                                : row.entry.type === 'file'
                                  ? icons.file
                                  : icons.link
                            "
                          /></svg
                      ></span>
                      <bdi>{{ row.entry.name }}</bdi>
                    </component>
                    <button
                      v-if="row.entry.path && files.canMutate('file_rename')"
                      class="row-action"
                      :disabled="busy"
                      :aria-label="`Move ${row.entry.name}`"
                      title="Move or rename"
                      @click="prompt('move', row.entry)"
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.move" /></svg>
                    </button>
                    <button
                      v-if="
                        row.entry.path && row.entry.deleteToken && files.canMutate('file_delete')
                      "
                      class="row-action remove"
                      :disabled="busy"
                      :aria-label="`Delete ${row.entry.name}`"
                      title="Delete"
                      @click="prompt('delete', row.entry)"
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.trash" /></svg>
                    </button>
                  </div>
                </li>
              </ul>
            </div>
          </aside>
          <section class="editor-pane" aria-label="Text editor">
            <div class="editor-head">
              <div class="editor-identity">
                <span class="doc-icon"
                  ><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.file" /></svg
                ></span>
                <div class="editor-title">
                  <p>Text editor</p>
                  <h2 :title="editor?.path">
                    <bdi>{{ editorName ?? 'No file open' }}</bdi>
                  </h2>
                </div>
              </div>
              <div v-if="editor && !opening" class="editor-actions">
                <button
                  v-if="!editor.revision"
                  class="file-button"
                  :disabled="busy"
                  @click="files.open(editor.path, true)"
                >
                  Reload file
                </button>
                <button
                  v-if="canSave"
                  data-test="save"
                  class="file-button primary"
                  :disabled="busy || !dirty"
                  @click="files.save()"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.save" /></svg
                  >{{ busy ? 'Saving…' : 'Save' }}
                </button>
              </div>
            </div>
            <div v-if="opening || !editor" class="editor-empty">
              <div class="paper-stack" aria-hidden="true">
                <svg viewBox="0 0 196 152" fill="none">
                  <circle
                    cx="98"
                    cy="76"
                    r="68"
                    stroke="currentColor"
                    opacity=".15"
                    stroke-dasharray="3 6"
                  />
                  <circle cx="98" cy="76" r="54" stroke="currentColor" opacity=".15" />
                  <path
                    d="M26 57h12m-6-6v12m125 36h12m-6-6v12M148 32h9m-4.5-4.5v9"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    opacity=".55"
                  />
                  <rect
                    x="66"
                    y="39"
                    width="62"
                    height="78"
                    rx="8"
                    transform="rotate(14 97 78)"
                    fill="var(--color-surface-raised)"
                    stroke="currentColor"
                    opacity=".48"
                  />
                  <path
                    d="M68 37h36l18 18v54a7 7 0 0 1-7 7H68a7 7 0 0 1-7-7V44a7 7 0 0 1 7-7Z"
                    fill="var(--color-surface)"
                    stroke="currentColor"
                    stroke-width="1.5"
                  />
                  <path
                    d="M104 37v14a4 4 0 0 0 4 4h14M76 71h31M76 83h31M76 95h19"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                  />
                </svg>
              </div>
              <h3 v-if="opening" role="status">Opening file…</h3>
              <template v-else
                ><h3>Pick up a file</h3>
                <p>Select a text file in the explorer to open it here.</p></template
              >
            </div>
            <template v-else>
              <form class="editor-tools" @submit.prevent="findNext">
                <label class="filter-field editor-find">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.search" /></svg>
                  <input
                    v-model="find"
                    data-test="find"
                    placeholder="Find in file"
                    aria-label="Find in file"
                    @input="findResult = ''"
                  />
                </label>
                <button data-test="find-next" type="submit" class="file-button">
                  <span>Find next</span
                  ><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.down" /></svg>
                </button>
                <span v-if="findResult" role="status" class="find-result">{{ findResult }}</span>
              </form>
              <textarea
                ref="textArea"
                v-model="draft"
                :readonly="!canSave || busy"
                aria-label="File contents"
                spellcheck="false"
                wrap="off"
                class="editor-text"
              />
              <footer class="editor-foot">
                <span class="buffer-state" :class="{ changed: dirty || !editor.revision }"
                  ><span class="status-dot" />{{
                    dirty
                      ? editor.revision
                        ? 'Unsaved changes'
                        : 'Unsaved changes · reload required'
                      : !editor.revision
                        ? 'Reload required'
                        : canSave
                          ? 'Saved'
                          : 'Read only'
                  }}</span
                >
                <bdi v-if="editorParent" class="editor-parent" :title="editorParent">{{
                  editorParent
                }}</bdi>
                <span class="encoding">UTF-8<span v-if="editor.bom"> + BOM</span></span
                ><span class="encoding">{{ editor.eol.toUpperCase() }}</span>
              </footer>
            </template>
          </section>
        </div>
      </template>
    </div>
    <dialog
      v-if="action && access === 'ready'"
      ref="dialog"
      class="file-dialog"
      aria-labelledby="file-dialog-title"
      @cancel.prevent="dismissDialog"
    >
      <form @submit.prevent="confirm">
        <span class="dialog-icon" :class="{ danger: action.kind === 'delete' }"
          ><svg viewBox="0 0 24 24" aria-hidden="true">
            <path :d="icons[action.kind === 'delete' ? 'trash' : action.kind]" /></svg
        ></span>
        <h2 id="file-dialog-title">
          {{
            { file: 'New file', folder: 'New folder', move: 'Move entry', delete: 'Delete entry?' }[
              action.kind
            ]
          }}
        </h2>
        <p v-if="action.kind === 'delete' && action.entry?.path">
          Delete <code dir="ltr">{{ displayFilePath(action.entry.path) }}</code
          >? This cannot be undone.
        </p>
        <p v-if="action.kind === 'file' || action.kind === 'folder'" class="create-location">
          Create in
          <code
            ><bdi>{{ action.target === '.' ? 'Workspace' : action.target }}</bdi></code
          >
        </p>
        <label v-if="action.kind !== 'delete'"
          >{{ action.kind === 'move' ? 'Destination (workspace-relative path)' : 'Name'
          }}<input v-model="input" required
        /></label>
        <div class="dialog-actions">
          <button
            type="button"
            class="file-button"
            :autofocus="action.kind === 'delete'"
            @click="dismissDialog"
          >
            Cancel
          </button>
          <button
            type="submit"
            class="file-button primary"
            :class="{ danger: action.kind === 'delete' }"
          >
            {{ action.kind === 'delete' ? 'Delete' : action.kind === 'move' ? 'Move' : 'Create' }}
          </button>
        </div>
      </form>
    </dialog>
  </div>
</template>

<style scoped src="./files-view.css"></style>
