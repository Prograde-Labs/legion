<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useAuth } from '../composables/useAuth.js';
import {
  displayFilePath,
  parentPath,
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
  entries,
  canSave,
} = files;
const textArea = ref<HTMLTextAreaElement>();
const find = ref('');
const findResult = ref('');
const action = ref<{ kind: 'file' | 'folder' | 'move' | 'delete'; entry?: FileEntry }>();
const input = ref('');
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
  action.value = { kind, ...(entry ? { entry: { ...entry } } : {}) };
}
function confirm() {
  const request = action.value;
  if (!request || busy.value || access.value !== 'ready') return;
  action.value = undefined;
  if (request.kind === 'delete' && request.entry?.path && request.entry.deleteToken)
    void files.remove(
      request.entry.path,
      request.entry.deleteToken,
      request.entry.type === 'directory',
    );
  else if (request.kind === 'move' && request.entry?.path)
    void files.move(request.entry.path, input.value);
  else if (request.kind === 'file' || request.kind === 'folder')
    void files.create(input.value, request.kind === 'folder');
}
</script>

<template>
  <main class="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg text-ink">
    <header class="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
      <div>
        <h1 class="text-lg font-semibold">Files</h1>
        <p class="text-sm opacity-70">Browse and edit text in your workspace</p>
      </div>
      <button
        v-if="access === 'ready' && rootId"
        class="file-button"
        :disabled="busy"
        @click="files.verify()"
      >
        Refresh
      </button>
    </header>
    <p v-if="notice" role="status" class="px-5 pt-3 text-sm">{{ notice }}</p>
    <div v-if="access === 'pending'" class="p-5">Checking Files access…</div>
    <div v-else-if="access === 'denied'" class="p-5" role="alert">
      Files requires direct permission to list and read files.
    </div>
    <div v-else-if="access === 'failed'" class="p-5" role="alert">
      Could not verify Files access.
      <button class="file-button" @click="files.verify()">Retry</button>
    </div>
    <div v-else-if="unavailable || !rootId" class="p-5" :role="unavailable ? 'alert' : 'status'">
      <template v-if="unavailable"
        ><p>
          Files is unavailable for this workspace. Ask your administrator to verify guarded file
          setup.
        </p>
        <p v-if="error" class="my-2 text-sm">{{ error }}</p>
        <button class="file-button" @click="files.verify()">Retry</button></template
      >
      <template v-else>Loading workspace…</template>
    </div>
    <template v-else>
      <div v-if="unknown || recovering" class="border-b border-line p-4" role="alert">
        <p>
          {{
            unknown
              ? 'A change may have completed. Files will not retry it. Copy any unsaved text before resetting.'
              : 'Refresh Files to finish resetting.'
          }}
        </p>
        <button v-if="unknown" class="file-button mt-2" @click="files.resetUnknown()">
          Reset Files
        </button>
        <button v-else class="file-button mt-2" @click="files.verify()">Retry refresh</button>
      </div>
      <p v-if="error" role="alert" class="border-b border-line px-5 py-3 text-sm">{{ error }}</p>
      <div
        class="grid min-h-0 flex-1 grid-cols-1 overflow-auto md:grid-cols-[minmax(16rem,24rem)_1fr]"
      >
        <aside
          class="overflow-auto border-b border-line p-4 md:border-r md:border-b-0"
          aria-label="Workspace browser"
        >
          <div class="mb-3 flex items-center gap-2">
            <button
              v-if="directory !== '.'"
              class="file-button"
              :disabled="busy"
              @click="files.go(parentPath(directory))"
            >
              Up</button
            ><strong class="break-all">{{ directory === '.' ? 'Workspace' : directory }}</strong>
          </div>
          <div class="mb-3 flex flex-wrap gap-2">
            <button
              v-if="files.canMutate('file_write')"
              data-test="create-file"
              class="file-button"
              :disabled="busy"
              @click="prompt('file')"
            >
              New file
            </button>
            <button
              v-if="files.canMutate('file_mkdir')"
              data-test="create-folder"
              class="file-button"
              :disabled="busy"
              @click="prompt('folder')"
            >
              New folder
            </button>
          </div>
          <p v-if="listing" role="status" class="text-sm">Loading folder…</p>
          <p
            v-else-if="
              !entries.some((entry) => directory !== '.' || entry.name !== '.legion-files-stage')
            "
            class="text-sm opacity-70"
          >
            No files yet
          </p>
          <ul class="space-y-1">
            <li
              v-for="(entry, index) in entries"
              :key="`${entry.path ?? entry.name}:${index}`"
              :data-test="`entry-${entry.name}`"
              class="flex items-center gap-1 rounded-md px-1 hover:bg-surface"
            >
              <button
                v-if="entry.path"
                class="min-w-0 flex-1 cursor-pointer truncate py-2 text-left"
                :title="entry.name"
                :disabled="busy"
                @click="entry.type === 'directory' ? files.go(entry.path) : files.open(entry.path)"
              >
                <span aria-hidden="true">{{ entry.type === 'directory' ? '▸' : '·' }}</span>
                {{ entry.name }}
              </button>
              <span
                v-else
                class="min-w-0 flex-1 truncate py-2 text-sm opacity-60"
                :title="entry.name"
                >{{ entry.name }}</span
              >
              <button
                v-if="entry.path && files.canMutate('file_rename')"
                class="file-button"
                :disabled="busy"
                :aria-label="`Move ${entry.name}`"
                @click="prompt('move', entry)"
              >
                Move
              </button>
              <button
                v-if="entry.path && entry.deleteToken && files.canMutate('file_delete')"
                class="file-button"
                :disabled="busy"
                :aria-label="`Delete ${entry.name}`"
                @click="prompt('delete', entry)"
              >
                Delete
              </button>
            </li>
          </ul>
        </aside>
        <section class="flex min-h-64 min-w-0 flex-col p-4" aria-label="Text editor">
          <p v-if="opening">Opening file…</p>
          <p v-else-if="!editor" class="opacity-70">Select a text file to open it.</p>
          <template v-else>
            <div class="mb-2 flex flex-wrap items-center gap-2">
              <h2 class="mr-auto break-all font-semibold">
                {{ editor.path }} <span v-if="dirty" class="text-sm font-normal">(unsaved)</span>
              </h2>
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
                class="file-button"
                :disabled="busy || !dirty"
                @click="files.save()"
              >
                {{ busy ? 'Saving…' : 'Save' }}
              </button>
            </div>
            <form class="mb-2 flex items-center gap-2" @submit.prevent="findNext">
              <input
                v-model="find"
                data-test="find"
                class="file-input"
                placeholder="Find in file"
                aria-label="Find in file"
                @input="findResult = ''"
              />
              <button data-test="find-next" type="submit" class="file-button">Find next</button>
              <span v-if="findResult" role="status" class="text-sm">{{ findResult }}</span>
            </form>
            <textarea
              ref="textArea"
              v-model="draft"
              :readonly="!canSave || busy"
              aria-label="File contents"
              spellcheck="false"
              wrap="off"
              class="file-input min-h-48 flex-1 resize-none font-mono text-sm"
            />
          </template>
        </section>
      </div>
    </template>
    <div
      v-if="action && access === 'ready'"
      class="fixed inset-0 z-30 grid place-items-center bg-black/50 px-4"
      @keydown.esc="action = undefined"
    >
      <form
        class="w-full max-w-md rounded-lg border border-line bg-bg p-5 shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-dialog-title"
        @submit.prevent="confirm"
      >
        <h2 id="file-dialog-title" class="mb-3 font-semibold">
          {{
            { file: 'New file', folder: 'New folder', move: 'Move entry', delete: 'Delete entry?' }[
              action.kind
            ]
          }}
        </h2>
        <p v-if="action.kind === 'delete' && action.entry?.path" class="mb-3 break-all">
          Delete <code dir="ltr" class="inline-block">{{ displayFilePath(action.entry.path) }}</code
          >? This cannot be undone.
        </p>
        <label v-else class="mb-3 flex flex-col gap-1 text-sm"
          >{{ action.kind === 'move' ? 'Destination (workspace-relative path)' : 'Name'
          }}<input v-model="input" class="file-input" required
        /></label>
        <div class="flex justify-end gap-2">
          <button type="button" class="file-button" @click="action = undefined">Cancel</button
          ><button type="submit" class="file-button">
            {{ action.kind === 'delete' ? 'Delete' : action.kind === 'move' ? 'Move' : 'Create' }}
          </button>
        </div>
      </form>
    </div>
  </main>
</template>

<style scoped>
.file-button {
  cursor: pointer;
  border: 1px solid var(--color-line);
  border-radius: 0.4rem;
  padding: 0.3rem 0.55rem;
  font-size: 0.875rem;
}
.file-button:disabled {
  cursor: default;
  opacity: 0.5;
}
.file-button:hover:not(:disabled),
.file-button:focus-visible {
  background: var(--color-surface);
}
.file-input {
  min-width: 0;
  border: 1px solid var(--color-line);
  border-radius: 0.4rem;
  padding: 0.45rem 0.6rem;
  background: var(--color-surface);
}
</style>
