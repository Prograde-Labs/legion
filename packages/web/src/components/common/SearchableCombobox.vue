<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';

interface Option {
  value: string;
  label: string;
  detail?: string;
}

defineOptions({ inheritAttrs: false });
const props = defineProps<{
  options: Option[];
  placeholder?: string;
  modelValue?: string | null;
  createLabel?: string;
  caseSensitiveCreate?: boolean;
  exclude?: string[];
}>();

const emit = defineEmits<{
  select: [value: string];
  'update:modelValue': [value: string];
}>();

const listId = useId();
const query = ref('');
const open = ref(false);
const active = ref(-1);
const limit = 50;
const selectedLabel = computed(
  () =>
    props.options.find((option) => option.value === props.modelValue)?.label ??
    props.modelValue ??
    '',
);

const matches = computed(() => {
  const terms = query.value.trim().toLowerCase().split(/\s+/);
  const excluded = new Set(props.exclude);
  return props.options.filter((option) => {
    if (excluded.has(option.value)) return false;
    const text = `${option.label} ${option.value} ${option.detail ?? ''}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  });
});

const choices = computed(() => {
  const text = query.value.trim();
  const normalized = text.toLowerCase();
  const blocksCreation = (value: string) =>
    props.caseSensitiveCreate ? value === text : value.toLowerCase() === normalized;
  const exact = matches.value.filter((option) => option.value.toLowerCase() === normalized);
  const visible = [
    ...exact,
    ...matches.value.filter((option) => option.value.toLowerCase() !== normalized),
  ].slice(0, limit);
  if (
    props.createLabel &&
    text &&
    !props.options.some((option) => blocksCreation(option.value)) &&
    !props.exclude?.some(blocksCreation)
  ) {
    visible.push({ value: text, label: `${props.createLabel} “${text}”` });
  }
  return visible;
});

watch(choices, () => {
  active.value = -1;
});

function close() {
  open.value = false;
  query.value = '';
  active.value = -1;
}

function select(option: Option) {
  close();
  emit('select', option.value);
  emit('update:modelValue', option.value);
}

function onInput(event: Event) {
  open.value = true;
  query.value = (event.target as HTMLInputElement).value;
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      event.preventDefault();
      open.value = true;
      const last = choices.value.length - 1;
      if (last < 0) return;
      active.value =
        event.key === 'ArrowDown'
          ? Math.min(active.value + 1, last)
          : active.value < 0
            ? last
            : Math.max(0, active.value - 1);
      void nextTick(() =>
        document
          .getElementById(`${listId}-${active.value}`)
          ?.scrollIntoView?.({ block: 'nearest' }),
      );
      break;
    }
    case 'Enter': {
      if (!open.value) return;
      event.preventDefault();
      const text = query.value.trim();
      const exact = choices.value.find((choice) => choice.value === text);
      const option =
        choices.value[active.value] ??
        exact ??
        (text && choices.value.length === 1 ? choices.value[0] : undefined);
      if (option) select(option);
      break;
    }
    case 'Escape':
      if (open.value) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
      break;
  }
}
</script>

<template>
  <div class="relative">
    <input
      v-bind="$attrs"
      :value="open ? query : selectedLabel"
      :placeholder="open ? placeholder : selectedLabel || placeholder"
      role="combobox"
      aria-autocomplete="list"
      :aria-expanded="open"
      :aria-controls="open ? listId : undefined"
      :aria-activedescendant="open && active >= 0 ? `${listId}-${active}` : undefined"
      autocomplete="off"
      class="w-full rounded border border-line bg-surface px-3 py-1.5 text-sm text-ink placeholder:text-faint focus:border-accent focus:outline-none"
      @input="onInput"
      @focus="open = true"
      @click="open = true"
      @blur="close"
      @keydown="onKeydown"
    />
    <div
      v-if="open"
      class="absolute z-50 mt-1 w-full rounded border border-line bg-surface-raised shadow-lg"
    >
      <ul
        :id="listId"
        role="listbox"
        :aria-label="placeholder || 'Options'"
        class="max-h-48 overflow-y-auto"
      >
        <li
          v-for="(option, index) in choices"
          :id="`${listId}-${index}`"
          :key="option.value"
          role="option"
          :aria-selected="active >= 0 ? active === index : option.value === modelValue"
          data-option
          class="cursor-pointer break-words px-3 py-2 text-sm text-ink hover:bg-surface"
          :class="{ 'bg-accent-soft': active === index }"
          @mousedown.prevent
          @click="select(option)"
        >
          {{ option.label }}
          <span v-if="option.detail" class="block text-xs text-muted">{{ option.detail }}</span>
        </li>
      </ul>
      <p v-if="!choices.length" role="status" class="px-3 py-2 text-sm text-muted">No results</p>
      <p
        v-else-if="matches.length > limit"
        role="status"
        class="border-t border-line px-3 py-2 text-xs text-muted"
      >
        Showing {{ limit }} of {{ matches.length }} matches. Type to narrow results.
      </p>
    </div>
  </div>
</template>
