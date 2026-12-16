<script setup lang="ts">
import { ref, computed, defineAsyncComponent, nextTick, watch, onUnmounted } from 'vue';
import { useProcess } from '../../composables/useProcess.js';
import { useToolAccess } from '../../composables/useToolAccess.js';
import ProcessStatusDot from './ProcessStatusDot.vue';
import AnsiOutput from './AnsiOutput.vue';
import { friendlyToolError } from '../../composables/friendlyToolError.js';

const props = defineProps<{ processId: string; workspaceId?: string }>();
const emit = defineEmits<{ deleted: [] }>();
const ProcessTerminal = defineAsyncComponent(() => import('./ProcessTerminal.vue'));

const { handle, chunks, subscribeTerminal, truncated, connected, error, stop, send, resize, del } =
  useProcess(props.processId, props.workspaceId);
const toolAccess = useToolAccess();
const canStop = computed(() => toolAccess.can('stop_process') === 'auto');
const canDelete = computed(() => toolAccess.can('delete_process') === 'auto');
const canWrite = computed(() => toolAccess.can('write_process_input') === 'auto');

// Elapsed timer
const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

function startTimer(): void {
  if (!timer)
    timer = setInterval(() => {
      now.value = Date.now();
    }, 1000);
}
function stopTimer(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

watch(
  () => handle.value?.status,
  (status) => {
    if (status === 'running') startTimer();
    else stopTimer();
  },
  { immediate: true },
);

onUnmounted(stopTimer);

const elapsed = computed(() => {
  if (!handle.value) return '';
  const start = new Date(handle.value.startedAt).getTime();
  const end = handle.value.exitedAt ? new Date(handle.value.exitedAt).getTime() : now.value;
  const s = Math.floor((end - start) / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
});

const isRunning = computed(() => handle.value?.status === 'running');
const terminalInteractive = computed(() => isRunning.value && canWrite.value && connected.value);

// Stdin
const stdinInput = ref('');
const sending = ref(false);
const stopping = ref(false);
const deleting = ref(false);
const confirmDelete = ref(false);
const deleteButton = ref<HTMLButtonElement | null>(null);
const cancelDeleteButton = ref<HTMLButtonElement | null>(null);
const actionError = ref<string | null>(null);
let terminalInput = '';
let sendingTerminal = false;
let terminalInputTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

async function flushTerminalInput(): Promise<void> {
  if (sendingTerminal || disposed || !terminalInteractive.value) return;
  sendingTerminal = true;
  try {
    while (terminalInput && !disposed && terminalInteractive.value) {
      const data = terminalInput;
      terminalInput = '';
      await send(data);
    }
  } catch (err) {
    terminalInput = '';
    actionError.value = friendlyToolError(err);
  } finally {
    sendingTerminal = false;
  }
}

function queueTerminalInput(data: string): void {
  if (!terminalInteractive.value) return;
  terminalInput += data;
  clearTimeout(terminalInputTimer);
  terminalInputTimer = setTimeout(() => void flushTerminalInput(), 8);
}

watch(terminalInteractive, (enabled) => {
  if (!enabled) terminalInput = '';
});

onUnmounted(() => {
  disposed = true;
  clearTimeout(terminalInputTimer);
});

let resizing = false;
let nextSize: [number, number] | undefined;

async function onResize(cols: number, rows: number): Promise<void> {
  nextSize = [cols, rows];
  if (resizing) return;
  resizing = true;
  try {
    while (nextSize && !disposed && terminalInteractive.value) {
      const [width, height] = nextSize;
      nextSize = undefined;
      try {
        await resize(width, height);
      } catch (err) {
        if (!disposed && terminalInteractive.value) actionError.value = friendlyToolError(err);
      }
    }
  } finally {
    resizing = false;
  }
}

async function onSend(): Promise<void> {
  if (!stdinInput.value || sending.value) return;
  actionError.value = null;
  sending.value = true;
  try {
    await send(stdinInput.value);
    stdinInput.value = '';
  } catch (err) {
    actionError.value = friendlyToolError(err);
  } finally {
    sending.value = false;
  }
}

async function onStop(): Promise<void> {
  if (stopping.value) return;
  actionError.value = null;
  stopping.value = true;
  try {
    await stop();
  } catch (err) {
    actionError.value = friendlyToolError(err);
  } finally {
    stopping.value = false;
  }
}

async function onDelete(): Promise<void> {
  if (deleting.value) return;
  actionError.value = null;
  deleting.value = true;
  try {
    await del();
    emit('deleted');
  } catch (err) {
    actionError.value = friendlyToolError(err);
  } finally {
    deleting.value = false;
    void promptDelete(false);
  }
}

async function promptDelete(show: boolean): Promise<void> {
  confirmDelete.value = show;
  await nextTick();
  (show ? cancelDeleteButton.value : deleteButton.value)?.focus();
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <div
      v-if="actionError"
      data-test="process-error"
      role="alert"
      class="border-b border-line px-4 py-2 text-xs text-danger"
    >
      {{ actionError }}
    </div>

    <div
      v-if="!handle && !error"
      class="flex-1 flex items-center justify-center text-faint text-xs"
    >
      Loading…
    </div>

    <div v-else-if="!handle" role="alert" class="px-4 py-8 text-sm text-danger">
      {{ error }}
    </div>

    <template v-else>
      <header class="shrink-0 border-b border-line px-4 py-3">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="truncate text-base font-semibold text-ink">
              {{ handle.name || handle.command }}
            </h2>
            <p
              v-if="handle.name || handle.args.length"
              class="truncate font-mono text-xs text-muted"
              :title="[handle.command, ...handle.args].join(' ')"
            >
              {{ [handle.command, ...handle.args].join(' ') }}
            </p>
          </div>
          <button
            v-if="canStop && isRunning"
            type="button"
            data-test="process-stop"
            :disabled="stopping"
            class="shrink-0 rounded border border-danger/40 px-3 py-1.5 text-xs text-danger hover:bg-danger/10 disabled:opacity-50"
            @click="onStop"
          >
            {{ stopping ? 'Stopping…' : 'Stop' }}
          </button>
          <button
            v-if="canDelete && !isRunning && handle.status !== 'starting'"
            ref="deleteButton"
            type="button"
            data-test="process-delete"
            :disabled="confirmDelete"
            class="shrink-0 rounded border border-line px-3 py-1.5 text-xs text-muted hover:text-ink disabled:opacity-50"
            @click="promptDelete(true)"
          >
            Delete
          </button>
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
          <ProcessStatusDot :status="handle.status" />
          <span
            v-if="handle.exitCode !== null"
            :class="handle.exitCode === 0 ? 'text-success' : 'text-danger'"
          >
            Exit code {{ handle.exitCode }}
          </span>
          <span>{{ handle.tty ? 'Interactive terminal' : 'Output log' }}</span>
          <span>PID {{ handle.pid }}</span>
          <span>{{ elapsed }}</span>
        </div>
      </header>
      <div
        v-if="confirmDelete"
        class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs"
      >
        <span id="delete-process-warning" class="mr-auto text-muted"
          >Permanently delete this process and its output?</span
        >
        <button
          ref="cancelDeleteButton"
          type="button"
          aria-describedby="delete-process-warning"
          class="px-2 py-1 text-muted hover:text-ink"
          :disabled="deleting"
          @click="promptDelete(false)"
        >
          Cancel
        </button>
        <button
          type="button"
          data-test="process-confirm-delete"
          aria-describedby="delete-process-warning"
          class="rounded border border-danger/40 px-2 py-1 text-danger disabled:opacity-50"
          :disabled="deleting"
          @click="onDelete"
        >
          {{ deleting ? 'Deleting…' : 'Delete process' }}
        </button>
      </div>
      <p v-if="error" role="alert" class="border-b border-line px-4 py-2 text-xs text-danger">
        {{ error }}
      </p>
      <p
        v-else-if="isRunning && !connected"
        role="status"
        class="border-b border-line px-4 py-2 text-xs text-muted"
      >
        Disconnected. Output will resume when the connection returns.
      </p>
      <p v-if="truncated" class="border-b border-line px-4 py-2 text-xs text-muted">
        Earlier output is outside the retained history.
      </p>
      <ProcessTerminal
        v-if="handle.tty"
        :subscribe="subscribeTerminal"
        :interactive="terminalInteractive"
        @input="queueTerminalInput"
        @resize="onResize"
      />
      <AnsiOutput v-else :chunks="chunks" class="min-h-0 flex-1" />

      <form
        v-if="!handle.tty && isRunning && canWrite"
        class="flex shrink-0 items-center gap-2 border-t border-line px-4 py-2.5"
        @submit.prevent="onSend"
      >
        <input
          v-model="stdinInput"
          placeholder="stdin…"
          aria-label="Process input"
          :disabled="sending"
          class="min-w-0 flex-1 rounded border border-line bg-bg px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent/50"
        />
        <button
          data-test="process-send"
          :disabled="!stdinInput || sending"
          class="text-xs px-3 py-1.5 rounded border border-line text-muted hover:text-ink hover:border-line-strong disabled:opacity-40"
        >
          {{ sending ? 'Sending…' : 'Send' }}
        </button>
      </form>
    </template>
  </div>
</template>
