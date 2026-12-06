<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import '@xterm/xterm/css/xterm.css';

const props = defineProps<{
  subscribe: (write: (bytes: Uint8Array, replay: boolean) => void) => () => void;
  interactive: boolean;
}>();
const emit = defineEmits<{
  input: [data: string];
  resize: [cols: number, rows: number];
}>();

const viewport = ref<HTMLDivElement | null>(null);
let terminal: Terminal | undefined;
let observer: ResizeObserver | undefined;
let fitTimer: ReturnType<typeof setTimeout> | undefined;
let unsubscribe: (() => void) | undefined;
let sentSize = '';
const pendingReplay = ref(0);

function queueFit(fit: FitAddon): void {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    if (!terminal || !viewport.value?.clientWidth || !viewport.value.clientHeight) return;
    fit.fit();
    const { cols, rows } = terminal;
    const size = `${cols}x${rows}`;
    if (props.interactive && sentSize !== size) {
      sentSize = size;
      emit('resize', cols, rows);
    }
  }, 80);
}

function send(data: string): void {
  if (props.interactive && !pendingReplay.value) emit('input', data);
}

onMounted(() => {
  if (!viewport.value) return;
  terminal = new Terminal({
    allowProposedApi: true,
    allowTransparency: false,
    cursorBlink: props.interactive,
    disableStdin: !props.interactive,
    fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace',
    fontSize: 13,
    scrollback: 5000,
    theme: { background: '#141820', foreground: '#eef2f8', cursor: '#eef2f8' },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
  terminal.open(viewport.value);
  fit.fit();
  terminal.textarea?.setAttribute('aria-label', 'Terminal input');
  terminal.onData(send);
  let escapePressed = false;
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;
    const leave =
      event.key === 'Tab' && (!props.interactive || pendingReplay.value || escapePressed);
    escapePressed = event.key === 'Escape';
    return !leave;
  });
  unsubscribe = props.subscribe((bytes, replay) => {
    if (!terminal) return;
    if (!replay) {
      terminal.write(bytes);
      return;
    }
    pendingReplay.value++;
    terminal.write(bytes, () => pendingReplay.value--);
  });
  observer = new ResizeObserver(() => queueFit(fit));
  observer.observe(viewport.value);
  watch(
    () => props.interactive && pendingReplay.value === 0,
    (enabled) => {
      if (terminal) terminal.options.disableStdin = !enabled;
    },
    { immediate: true },
  );
  watch(
    () => props.interactive,
    (interactive) => {
      if (!terminal) return;
      terminal.options.cursorBlink = interactive;
      sentSize = '';
      queueFit(fit);
    },
  );
  queueFit(fit);
});

onUnmounted(() => {
  clearTimeout(fitTimer);
  observer?.disconnect();
  unsubscribe?.();
  terminal?.dispose();
  terminal = undefined;
});
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col bg-[#141820]">
    <div
      ref="viewport"
      data-test="process-terminal"
      class="m-2 min-h-0 min-w-0 flex-1 focus-within:outline focus-within:outline-accent"
    />
    <p
      v-if="pendingReplay"
      role="status"
      class="border-t border-white/10 px-3 py-2 text-xs text-slate-300"
    >
      Restoring terminal output…
    </p>
    <div
      v-else-if="interactive"
      class="flex flex-wrap items-center gap-1 border-t border-white/10 px-2 py-1 text-xs text-slate-300"
    >
      <span class="mr-auto px-1">Click to type or paste. Press Esc then Tab to leave.</span>
      <button type="button" class="rounded px-2 py-1 hover:bg-white/10" @click="send('\x1b')">
        Esc
      </button>
      <button type="button" class="rounded px-2 py-1 hover:bg-white/10" @click="send('\t')">
        Tab
      </button>
      <button type="button" class="rounded px-2 py-1 hover:bg-white/10" @click="send('\x03')">
        Ctrl+C
      </button>
      <button type="button" class="rounded px-2 py-1 hover:bg-white/10" @click="send('\x04')">
        Ctrl+D
      </button>
    </div>
    <p v-else class="border-t border-white/10 px-3 py-2 text-xs text-slate-300">
      Read-only terminal. Saved output may look different at another window size.
    </p>
  </div>
</template>
