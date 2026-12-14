<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useLegionApi } from '../../composables/useLegionApi.js';
import { useToolAccess } from '../../composables/useToolAccess.js';
import type { ProcessHandle } from '@legion-collective/types';

const emit = defineEmits<{ started: [id: string] }>();
const props = withDefaults(
  defineProps<{ workspaceId?: string; workspaceName?: string; ttyAvailable?: boolean }>(),
  { ttyAvailable: true },
);

const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const canStart = computed(() => toolAccess.can('start_process') === 'auto');

const command = ref('');
const args = ref<{ id: number; value: string }[]>([]);
const argumentsEl = ref<HTMLElement | null>(null);
let nextArg = 0;
const name = ref('');
const cwd = ref('');
const tty = ref(false);
const shell = ref(false);
const submitting = ref(false);
const error = ref<string | null>(null);

const canSubmit = computed(
  () => canStart.value && command.value.trim().length > 0 && !submitting.value,
);

async function addArgument(): Promise<void> {
  args.value.push({ id: nextArg++, value: '' });
  await nextTick();
  const inputs = argumentsEl.value?.querySelectorAll('input');
  if (inputs) inputs[inputs.length - 1]?.focus();
}

async function onSubmit(): Promise<void> {
  if (!canSubmit.value) return;
  submitting.value = true;
  error.value = null;
  try {
    const handle = await execute<ProcessHandle>('start_process', {
      command: command.value.trim(),
      args: shell.value ? [] : args.value.map((arg) => arg.value),
      ...(name.value.trim() ? { name: name.value.trim() } : {}),
      ...(cwd.value.trim() ? { cwd: cwd.value.trim() } : {}),
      ...(props.workspaceId ? { workspace: props.workspaceId } : {}),
      tty: props.ttyAvailable !== false && tty.value,
      shell: shell.value,
    });
    emit('started', handle.id);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="min-h-0 flex-1 overflow-y-auto p-4 sm:p-8">
    <div class="mx-auto w-full max-w-lg">
      <h2 class="mb-1 text-lg font-semibold text-ink">Start a process</h2>
      <p class="mb-5 text-sm text-muted">
        Run a command in {{ workspaceName ?? 'your default workspace' }}.
      </p>

      <div
        v-if="!canStart"
        data-test="start-denied"
        class="rounded border border-line bg-surface px-3 py-2 text-xs text-faint"
      >
        You do not have permission to start processes on this collective.
      </div>

      <form v-else class="space-y-4" @submit.prevent="onSubmit">
        <div>
          <label for="process-command" class="mb-1 block text-xs font-medium text-ink"
            >Command</label
          >
          <input
            id="process-command"
            v-model="command"
            :placeholder="shell ? 'command e.g. npm run dev' : 'command e.g. npm'"
            aria-describedby="process-command-help"
            class="w-full rounded border border-line bg-bg px-3 py-2 font-mono text-sm text-ink outline-none focus:border-accent/50"
          />
          <p id="process-command-help" class="mt-1 text-xs text-muted">
            {{
              shell
                ? 'The shell interprets this command, including quotes, pipes, and substitutions.'
                : 'Enter the executable. Add its arguments below.'
            }}
          </p>
        </div>

        <fieldset v-if="!shell">
          <legend class="text-xs font-medium text-ink">Arguments</legend>
          <p class="mb-2 text-xs text-muted">
            Each field is one argument. Spaces and empty values are kept.
          </p>
          <div ref="argumentsEl" class="space-y-2">
            <div v-for="(arg, index) in args" :key="arg.id" class="flex items-center gap-2">
              <input
                v-model="arg.value"
                :aria-label="`Argument ${index + 1}`"
                data-test="process-argument"
                class="min-w-0 flex-1 rounded border border-line bg-bg px-3 py-2 font-mono text-sm text-ink outline-none focus:border-accent/50"
              />
              <button
                type="button"
                class="px-2 py-1 text-xs text-muted hover:text-ink"
                :aria-label="`Remove argument ${index + 1}`"
                @click="args.splice(index, 1)"
              >
                Remove
              </button>
            </div>
          </div>
          <button
            type="button"
            data-test="process-add-argument"
            class="mt-2 rounded border border-line px-3 py-1.5 text-xs font-medium text-ink hover:bg-surface-raised"
            @click="addArgument"
          >
            Add argument
          </button>
        </fieldset>

        <div class="grid gap-3 sm:grid-cols-2">
          <div>
            <label for="process-name" class="mb-1 block text-xs font-medium text-ink"
              >Name (optional)</label
            >
            <input
              id="process-name"
              v-model="name"
              placeholder="display name"
              class="w-full bg-bg border border-line rounded px-3 py-2 text-xs text-ink outline-none focus:border-accent/50"
            />
          </div>
          <div>
            <label for="process-cwd" class="mb-1 block text-xs font-medium text-ink"
              >Working directory (optional)</label
            >
            <input
              id="process-cwd"
              v-model="cwd"
              :placeholder="
                workspaceId ? 'Relative to workspace root' : 'Default workspace directory'
              "
              class="w-full bg-bg border border-line rounded px-3 py-2 text-xs text-ink outline-none focus:border-accent/50 font-mono"
            />
          </div>
        </div>

        <div class="space-y-3 rounded border border-line bg-surface p-3 text-xs text-muted">
          <label v-if="ttyAvailable !== false" class="flex cursor-pointer items-start gap-2">
            <input v-model="tty" type="checkbox" class="mt-0.5 accent-[var(--color-accent)]" />
            <span
              ><span class="block font-medium text-ink">Interactive terminal (TTY)</span>Use for
              shells and programs that respond to keys or redraw the screen. Leave off for a regular
              output log.</span
            >
          </label>
          <label class="flex cursor-pointer items-start gap-2">
            <input v-model="shell" type="checkbox" class="mt-0.5 accent-[var(--color-accent)]" />
            <span
              ><span class="block font-medium text-ink">Run through a shell</span>Use for a command
              line with pipes, redirections, or shell syntax.</span
            >
          </label>
        </div>

        <div
          v-if="error"
          role="alert"
          class="text-xs text-danger bg-danger/10 border border-danger/20 rounded px-3 py-2"
        >
          {{ error }}
        </div>

        <button
          type="submit"
          :disabled="!canSubmit"
          class="w-full px-4 py-2 text-xs font-semibold rounded border transition-colors"
          :class="
            canSubmit
              ? 'bg-accent-soft border-accent/40 text-accent hover:brightness-110'
              : 'border-line text-faint cursor-not-allowed'
          "
        >
          {{ submitting ? 'Starting…' : 'Start process' }}
        </button>
      </form>
    </div>
  </div>
</template>
