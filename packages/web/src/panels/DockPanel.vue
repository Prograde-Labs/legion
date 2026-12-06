<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { lookupPanel, useDock } from './registry.js';

const props = defineProps<{ overlay?: boolean }>();
const emit = defineEmits<{ jump: [messageId: string]; close: [] }>();

const dock = useDock();
const panel = ref<HTMLDialogElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);

function setPresentation(): void {
  const dialog = panel.value;
  if (!dialog) return;
  if (props.overlay) {
    if (dialog.open) dialog.close();
    dialog.showModal();
    closeButton.value?.focus();
  } else {
    if (dialog.matches(':modal')) dialog.close();
    dialog.open = true;
  }
}

onMounted(() => {
  setPresentation();
  const parent = panel.value?.parentElement;
  if (!parent || typeof ResizeObserver === 'undefined') return;
  const observeWidth = (): void => {
    if (!parent.clientWidth) return;
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    maxWidth.value = Math.max(minWidth, Math.min(42 * rem, parent.clientWidth - 48 * rem));
  };
  resizeObserver = new ResizeObserver(observeWidth);
  resizeObserver.observe(parent);
  observeWidth();
});
onUnmounted(() => resizeObserver?.disconnect());
watch(() => props.overlay, setPresentation, { flush: 'post' });

const activeTab = computed(() => dock.tabs.value.find((t) => t.id === dock.activeId.value) ?? null);
const activeEntry = computed(() =>
  activeTab.value ? lookupPanel(activeTab.value.payload['tool'] as string) : null,
);

let dragFrom = -1;
function onDragStart(index: number): void {
  dragFrom = index;
}
function onDrop(index: number): void {
  if (dragFrom >= 0) dock.reorder(dragFrom, index);
  dragFrom = -1;
}

async function closeTab(id: string): Promise<void> {
  dock.close(id);
  if (!dock.isOpen.value) return;
  await nextTick();
  panel.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
}

const minWidth = 280;
const maxWidth = ref(672);
const renderedWidth = computed(() =>
  Math.max(minWidth, Math.min(maxWidth.value, dock.width.value)),
);
let resizeObserver: ResizeObserver | undefined;
let resize: { x: number; width: number } | null = null;

function setWidth(width: number): void {
  dock.width.value = Math.max(minWidth, Math.min(maxWidth.value, Math.round(width)));
}

function startResize(event: PointerEvent): void {
  if (event.button !== 0 || !panel.value) return;
  const handle = event.currentTarget as HTMLElement;
  handle.focus();
  handle.setPointerCapture(event.pointerId);
  resize = { x: event.clientX, width: panel.value.offsetWidth };
}

function moveResize(event: PointerEvent): void {
  if (resize) setWidth(resize.width + resize.x - event.clientX);
}

function resizeWithKeyboard(event: KeyboardEvent): void {
  const width = panel.value?.offsetWidth ?? dock.width.value;
  if (event.key === 'ArrowLeft') setWidth(width + 24);
  else if (event.key === 'ArrowRight') setWidth(width - 24);
  else return;
  event.preventDefault();
}
</script>

<template>
  <dialog
    id="chat-details"
    ref="panel"
    data-test="dock-root"
    aria-labelledby="chat-details-title"
    :aria-modal="overlay || undefined"
    :role="overlay ? undefined : 'complementary'"
    class="m-0 h-full max-h-none flex-col overflow-hidden bg-bg text-ink open:flex"
    :class="
      overlay
        ? 'fixed inset-0 w-full max-w-none'
        : 'relative max-w-[min(42rem,calc(100%_-_48rem))] min-w-[280px] shrink-0 border-l border-line'
    "
    :style="overlay ? undefined : { width: `${renderedWidth}px` }"
    @cancel.prevent="emit('close')"
  >
    <header
      class="flex min-h-12 shrink-0 items-center justify-between gap-3 border-b border-line px-4"
    >
      <h2 id="chat-details-title" class="text-sm font-semibold">Chat details</h2>
      <button
        ref="closeButton"
        type="button"
        class="rounded-md px-3 py-2 text-sm text-muted hover:bg-surface"
        aria-label="Close chat details"
        autofocus
        @click="emit('close')"
      >
        Close
      </button>
    </header>
    <div
      v-if="dock.tabs.value.length"
      aria-label="Open details"
      role="group"
      class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-surface px-3 py-2"
    >
      <div
        v-for="(tab, index) in dock.tabs.value"
        :key="tab.id"
        draggable="true"
        class="flex shrink-0 items-center rounded-lg border border-transparent"
        :class="{ 'border-line bg-bg text-ink': tab.id === dock.activeId.value }"
        @dragstart="onDragStart(index)"
        @dragend="dragFrom = -1"
        @dragover.prevent
        @drop="onDrop(index)"
      >
        <button
          type="button"
          data-test="dock-tab"
          class="max-w-36 truncate rounded-md px-2 py-2 text-xs font-medium hover:text-accent"
          :title="tab.title"
          :aria-pressed="tab.id === dock.activeId.value"
          @click="dock.activeId.value = tab.id"
          @keydown.alt.left.prevent="dock.reorder(index, index - 1)"
          @keydown.alt.right.prevent="dock.reorder(index, index + 1)"
        >
          {{ tab.title }}
        </button>
        <button
          type="button"
          data-test="dock-tab-close"
          class="rounded-md px-2 py-1 text-muted hover:text-danger"
          :aria-label="`Close ${tab.title}`"
          @click="closeTab(tab.id)"
        >
          ×
        </button>
      </div>
    </div>
    <div class="min-h-0 flex-1 overflow-hidden">
      <component
        v-if="activeTab && activeEntry"
        :key="activeTab.id"
        :is="activeEntry.component"
        :payload="activeTab.payload"
        @jump="emit('jump', $event)"
      />
      <p v-else class="p-4 text-sm text-muted">
        Select a tool call or sub-chat in the conversation to see its details here.
      </p>
    </div>
    <div
      v-if="!overlay"
      data-test="dock-resize"
      role="separator"
      tabindex="0"
      aria-label="Resize chat details"
      aria-orientation="vertical"
      :aria-valuemin="minWidth"
      :aria-valuemax="maxWidth"
      :aria-valuenow="renderedWidth"
      :aria-valuetext="`${renderedWidth} pixels`"
      class="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize touch-none hover:bg-accent/20 focus-visible:bg-accent/20"
      @pointerdown="startResize"
      @pointermove="moveResize"
      @lostpointercapture="resize = null"
      @keydown="resizeWithKeyboard"
    />
  </dialog>
</template>
