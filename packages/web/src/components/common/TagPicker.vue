<script setup lang="ts">
import { computed } from 'vue';
import SearchableCombobox from './SearchableCombobox.vue';

const props = defineProps<{
  options: { value: string; label: string; detail?: string; tagLabel?: string }[];
  label: string;
  placeholder: string;
  createLabel?: string;
  caseSensitiveCreate?: boolean;
  emptyText?: string;
  readonly?: boolean;
}>();

const tags = defineModel<string[]>({ required: true });
const labels = computed(
  () => new Map(props.options.map(({ value, label, tagLabel }) => [value, tagLabel ?? label])),
);

function add(value: string) {
  if (!tags.value.includes(value)) tags.value = [...tags.value, value];
}

function remove(value: string) {
  tags.value = tags.value.filter((tag) => tag !== value);
}
</script>

<template>
  <div class="space-y-1.5">
    <p class="text-xs font-medium text-muted">{{ label }}</p>
    <ul v-if="tags.length" :aria-label="label" class="flex flex-wrap gap-1.5">
      <li
        v-for="tag in tags"
        :key="tag"
        class="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface pl-2 text-xs text-ink"
        :class="{ 'py-1 pr-2': readonly }"
      >
        <span class="break-all">{{ labels.get(tag) ?? tag }}</span>
        <button
          v-if="!readonly"
          type="button"
          :aria-label="`Remove ${labels.get(tag) ?? tag}`"
          class="grid size-7 shrink-0 place-items-center rounded-r-md text-muted hover:bg-accent-soft hover:text-ink"
          @click="remove(tag)"
        >
          ×
        </button>
      </li>
    </ul>
    <p v-else-if="emptyText" class="text-xs text-muted">{{ emptyText }}</p>
    <SearchableCombobox
      v-if="!readonly"
      :aria-label="label"
      :options="options"
      :exclude="tags"
      :placeholder="placeholder"
      :create-label="createLabel"
      :case-sensitive-create="caseSensitiveCreate"
      @select="add"
    />
  </div>
</template>
