<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';
import {
  displayFilePath,
  useWorkspaceFiles,
  type FileEntry,
} from '../composables/useWorkspaceFiles.js';

const auth = useAuth();
const files = useWorkspaceFiles();
const {
  access,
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
const icons = {
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  file: 'M7 3h7l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5a2 2 0 0 1 2-2Zm7 0v6h5M8 13h8m-8 4h6',
  link: 'M10 8 7 11a4 4 0 0 0 6 6l3-3m-2 2 3-3a4 4 0 0 0-6-6L8 10',
  refresh: 'M20 10a8 8 0 1 0-1.4 6M20 4v6h-6',
  search: 'M16 16l4 4m-2-9a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  add: 'M12 5v14M5 12h14',
  down: 'm6 9 6 6 6-6',
  chevron: 'm9 6 6 6-6 6',
  move: 'M5 8h14m-4-4 4 4-4 4M19 16H5m4-4-4 4 4 4',
  trash: 'M4 7h16m-10 0V4h4v3M7 7l1 13h8l1-13m-7 4v5m4-5v5',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v10H5z',
  save: 'M5 4h12l3 3v13H4V5a1 1 0 0 1 1-1Zm3 0v6h8V4M8 20v-6h8v6',
};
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
onBeforeRouteLeave(() => {
  if (!auth.getToken()) return true;
  if (
    (unknown.value || busy.value) &&
    !window.confirm('A previous change may still complete. Leave Files?')
  )
    return false;
  return files.discardAllowed();
});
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
    <header class="page-heading">
      <div class="heading-lockup">
        <span class="page-mark"
          ><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.folder" /></svg
        ></span>
        <div class="heading-title">
          <h1>Files</h1>
          <p class="heading-context">Workspace</p>
        </div>
      </div>
      <button
        v-if="access === 'ready' && rootId"
        class="file-button"
        :disabled="busy"
        @click="files.verify()"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="icons.refresh" /></svg> Refresh
      </button>
    </header>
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
                <span>Workspace tree</span>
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
                      'selected-folder': row.entry.path === directory,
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

<style scoped>
.files-page {
  --quiet: color-mix(in srgb, var(--color-text) 70%, var(--color-bg));
  --hairline: var(--color-border);
  --well: color-mix(in srgb, var(--color-bg) 74%, var(--color-surface));
  display: flex;
  height: 100%;
  min-height: 0;
  min-width: 0;
  flex-direction: column;
  overflow: auto;
  color: var(--color-text);
  background:
    radial-gradient(ellipse at 15% 0%, var(--color-accent-soft), transparent 35rem), var(--color-bg);
}
.files-page svg {
  width: 1.15rem;
  height: 1.15rem;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.65;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.page-heading,
.files-body {
  width: 100%;
}
.page-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.7rem;
  padding: 0.45rem clamp(0.65rem, 1.4vw, 1.1rem);
  border-bottom: 1px solid var(--hairline);
}
.heading-lockup,
.editor-identity {
  display: flex;
  align-items: center;
  gap: 0.85rem;
  min-width: 0;
}
.heading-title {
  display: flex;
  align-items: baseline;
  gap: 0.6rem;
}
.page-heading h1 {
  font-size: 1.13rem;
  font-weight: 700;
  letter-spacing: -0.045em;
}
.heading-context {
  color: var(--quiet);
  font-size: 0.74rem;
}
.page-mark,
.doc-icon,
.dialog-icon {
  display: grid;
  place-items: center;
  flex: none;
  color: var(--color-accent);
  background: var(--color-accent-soft);
  border: 1px solid var(--color-border-strong);
}
.page-mark {
  width: 2.05rem;
  height: 2.05rem;
  border-radius: 0.58rem;
}
.page-mark svg {
  width: 1.15rem;
  height: 1.15rem;
}
.files-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 0.7rem;
}
.files-frame {
  flex: 1;
  min-height: 19rem;
  display: grid;
  grid-template-columns: clamp(16rem, 22vw, 23rem) minmax(0, 1fr);
  overflow: hidden;
  background: var(--color-surface);
}
.explorer,
.editor-pane {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.explorer {
  background: var(--color-surface-raised);
  border-right: 1px solid var(--hairline);
}
.explorer-head {
  display: grid;
  gap: 0.55rem;
  padding: 0.65rem 0.75rem;
  border-bottom: 1px solid var(--hairline);
}
.pane-title {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.4rem;
}
.pane-title h2 {
  font-size: 0.95rem;
  font-weight: 650;
  letter-spacing: -0.025em;
}
.pane-title span {
  font-size: 0.67rem;
  color: var(--quiet);
}
.breadcrumbs {
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: thin;
  padding: 0.15rem 0.18rem 0.24rem;
}
.breadcrumbs ol,
.breadcrumbs li {
  display: flex;
  align-items: center;
  gap: 0.33rem;
}
.breadcrumbs li {
  flex: none;
  font-size: 0.76rem;
  color: var(--quiet);
}
.breadcrumbs svg {
  width: 0.8rem;
  height: 0.8rem;
}
.breadcrumbs .root-icon {
  color: var(--color-accent);
  width: 1rem;
  height: 1rem;
}
.breadcrumbs span,
.breadcrumbs button {
  max-width: 12rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  unicode-bidi: isolate;
}
.breadcrumbs span {
  color: var(--color-text);
  font-weight: 600;
}
.breadcrumbs button {
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 0.2rem;
}
.filter-field {
  display: flex;
  align-items: center;
  gap: 0.52rem;
  height: 2.25rem;
  border: 1px solid var(--hairline);
  border-radius: 0.54rem;
  background: var(--well);
  color: var(--quiet);
  padding: 0 0.68rem;
  min-width: 0;
}
.filter-field svg {
  width: 0.95rem;
  height: 0.95rem;
}
.filter-field:focus-within {
  border-color: var(--color-accent);
}
.filter-field input {
  width: 100%;
  min-width: 0;
  outline: none;
  color: var(--color-text);
  font-size: 0.8rem;
}
.filter-field input::placeholder {
  color: var(--quiet);
}
.create-actions,
.editor-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.4rem;
}
.file-button,
.row-action {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.42rem;
}
.file-button {
  min-height: 2.2rem;
  border: 1px solid var(--hairline);
  background: var(--color-surface);
  padding: 0.35rem 0.69rem;
  border-radius: 0.54rem;
  font-size: 0.77rem;
  font-weight: 600;
  white-space: nowrap;
}
.file-button svg {
  width: 0.92rem;
  height: 0.92rem;
}
.file-button:hover:not(:disabled),
.row-action:hover:not(:disabled) {
  background: var(--color-accent-soft);
  border-color: var(--color-border-strong);
}
.file-button:disabled,
.row-action:disabled {
  cursor: default;
  opacity: 0.55;
}
.file-button.primary:not(:disabled) {
  color: var(--color-on-accent);
  background: var(--color-accent);
  border-color: transparent;
}
.file-button.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}
.file-button.primary.danger {
  background: var(--color-danger);
  color: var(--color-bg);
}
button:focus-visible,
.editor-text:focus-visible,
.file-dialog input:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.file-list {
  overflow: auto;
  flex: 1;
  padding: 0.35rem 0.45rem;
}
.list-state {
  color: var(--quiet);
  font-size: 0.79rem;
  padding: 0.8rem 0.55rem;
}
.entry-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 0.18rem;
  padding-right: 0.22rem;
  border-radius: 0.48rem;
  border: 1px solid transparent;
}
.entry-row,
.branch-state {
  margin-inline-start: calc(var(--depth) * 0.67rem);
}
.tree-caret {
  display: grid;
  place-items: center;
  width: 0.72rem;
  flex: none;
  color: var(--quiet);
}
.tree-caret svg {
  width: 0.72rem;
  height: 0.72rem;
}
.entry-row.selected-folder {
  background: var(--color-accent-soft);
}
.branch-state {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.36rem 0.45rem 0.36rem 1.3rem;
  font-size: 0.73rem;
  color: var(--quiet);
}
.create-location {
  margin-bottom: 0.6rem;
  overflow-wrap: anywhere;
}
.message,
.route-state {
  margin-inline: 0.65rem;
}
.files-body > :first-child:not(.files-frame) {
  margin-top: 0.55rem;
}
.entry-row:hover {
  background: var(--color-surface);
}
.entry-row.selected {
  border-color: var(--color-border-strong);
  background: var(--color-accent-soft);
}
.entry-name {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  text-align: start;
  gap: 0.55rem;
  min-height: 2rem;
  padding: 0.25rem 0.44rem;
  font-size: 0.81rem;
}
button.entry-name:not(:disabled) {
  cursor: pointer;
}
span.entry-name {
  color: var(--quiet);
}
.entry-name bdi,
.editor-title h2,
.editor-parent {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.entry-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 1.35rem;
  height: 1.35rem;
  border-radius: 0.39rem;
  color: var(--quiet);
  background: var(--well);
}
.entry-icon svg {
  width: 1rem;
  height: 1rem;
}
.entry-icon.directory {
  color: var(--color-warning);
  background: color-mix(in srgb, var(--color-warning) 11%, transparent);
}
.entry-icon.file {
  color: var(--color-accent);
  background: var(--color-accent-soft);
}
.row-action {
  width: 1.85rem;
  height: 1.85rem;
  flex: none;
  border: 1px solid transparent;
  border-radius: 0.4rem;
  color: var(--quiet);
}
.row-action svg {
  width: 0.95rem;
  height: 0.95rem;
}
.row-action.remove:hover:not(:disabled) {
  color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  border-color: transparent;
}
@media (hover: hover) and (pointer: fine) {
  .row-action {
    opacity: 0.73;
  }
  .entry-row:hover .row-action,
  .entry-row:focus-within .row-action {
    opacity: 1;
  }
}
.editor-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.65rem;
  border-bottom: 1px solid var(--hairline);
  padding: 0.55rem 0.85rem;
}
.doc-icon,
.dialog-icon {
  width: 2.32rem;
  height: 2.32rem;
  border-radius: 0.65rem;
}
.editor-title {
  min-width: 0;
}
.editor-title p {
  font-size: 0.64rem;
  text-transform: uppercase;
  letter-spacing: 0.11em;
  color: var(--quiet);
  font-weight: 650;
}
.editor-title h2 {
  font-size: 0.98rem;
  letter-spacing: -0.025em;
  font-weight: 650;
}
.editor-empty {
  min-height: 0;
  display: grid;
  flex: 1;
  place-content: center;
  justify-items: center;
  text-align: center;
  padding: 1rem;
  background: radial-gradient(ellipse at center, var(--color-accent-soft), transparent 48%);
}
.paper-stack {
  color: var(--color-accent);
  margin-bottom: 0.3rem;
}
.paper-stack svg {
  width: 10rem;
  height: auto;
  stroke: none;
}
.editor-empty h3 {
  font-size: 1.25rem;
  font-weight: 650;
  letter-spacing: -0.04em;
}
.editor-empty p {
  font-size: 0.82rem;
  color: var(--quiet);
  margin-top: 0.3rem;
}
.editor-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.44rem;
  padding: 0.4rem 0.85rem;
  border-bottom: 1px solid var(--hairline);
  background: var(--color-surface-raised);
}
.editor-find {
  width: 14rem;
  max-width: 100%;
}
.find-result {
  color: var(--quiet);
  font-size: 0.73rem;
}
.editor-text {
  width: 100%;
  min-height: 0;
  flex: 1;
  resize: none;
  padding: 1.2rem clamp(0.9rem, 2.2vw, 1.9rem);
  background: var(--well);
  color: var(--color-text);
  font: 0.86rem/1.75 var(--font-mono);
  tab-size: 4;
  caret-color: var(--color-accent);
}
.editor-text:focus-visible {
  outline-offset: -2px;
}
.editor-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem 0.8rem;
  padding: 0.52rem 1rem;
  border-top: 1px solid var(--hairline);
  background: var(--color-surface-raised);
  font-size: 0.69rem;
  color: var(--quiet);
}
.buffer-state {
  display: inline-flex;
  align-items: center;
  gap: 0.42rem;
  margin-right: auto;
}
.status-dot {
  width: 0.42rem;
  height: 0.42rem;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.buffer-state.changed {
  color: var(--color-warning);
}
.editor-parent,
.encoding {
  font-family: var(--font-mono);
}
.editor-parent {
  flex: 0 1 12rem;
}
.encoding {
  white-space: nowrap;
}
.route-state,
.message {
  border: 1px solid var(--hairline);
  background: var(--color-surface);
  border-radius: 0.8rem;
}
.route-state {
  padding: 2rem;
  display: grid;
  gap: 0.6rem;
  justify-items: start;
}
.route-state h2 {
  font-weight: 650;
}
.route-state p {
  color: var(--quiet);
}
.message {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  flex-wrap: wrap;
  padding: 0.6rem 0.85rem;
  font-size: 0.8rem;
}
.message.success .status-dot {
  color: var(--color-success);
}
.message.warning {
  border-color: color-mix(in srgb, var(--color-warning) 38%, var(--hairline));
}
.file-dialog::backdrop {
  background: #050912b5;
}
.file-dialog {
  width: min(calc(100% - 2rem), 27rem);
  margin: auto;
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--hairline);
  border-radius: 1rem;
  padding: 1.3rem;
  box-shadow: 0 1.4rem 5rem #0008;
}
.file-dialog h2 {
  font-size: 1.25rem;
  font-weight: 650;
  margin: 0.68rem 0 0.57rem;
  letter-spacing: -0.04em;
}
.file-dialog p,
.file-dialog label {
  color: var(--quiet);
  font-size: 0.84rem;
}
.file-dialog label {
  display: grid;
  gap: 0.35rem;
}
.file-dialog input {
  min-width: 0;
  border: 1px solid var(--hairline);
  border-radius: 0.4rem;
  padding: 0.47rem 0.65rem;
  background: var(--well);
  color: var(--color-text);
}
.file-dialog code {
  overflow-wrap: anywhere;
  color: var(--color-text);
}
.dialog-icon.danger {
  color: var(--color-danger);
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  border-color: transparent;
}
.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 0.45rem;
  margin-top: 1.1rem;
}
@media (max-width: 700px) {
  .files-frame {
    grid-template-columns: minmax(0, 1fr);
    flex: none;
  }
  .explorer {
    border-right: 0;
    border-bottom: 1px solid var(--hairline);
  }
  .file-list {
    max-height: min(16rem, 36dvh);
  }
  .editor-pane {
    min-height: 24rem;
  }
  .editor-text {
    min-height: 15rem;
  }
}
</style>
