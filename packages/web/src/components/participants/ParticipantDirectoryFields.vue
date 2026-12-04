<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BaseParticipant } from '@legion-collective/types';

const props = defineProps<{
  groups: string[];
  contacts: string[];
  contactGroups: string[];
  restricted: boolean;
  roster: BaseParticipant[];
}>();

const emit = defineEmits<{
  'update:groups': [value: string[]];
  'update:contacts': [value: string[]];
  'update:contactGroups': [value: string[]];
  'update:restricted': [value: boolean];
}>();

function splitList(value: string): string[] {
  const seen = new Set<string>();
  for (const part of value.split(',')) {
    const trimmed = part.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

const groupsText = computed({
  get: () => props.groups.join(', '),
  set: (value: string) => emit('update:groups', splitList(value)),
});

const contactGroupsText = computed({
  get: () => props.contactGroups.join(', '),
  set: (value: string) => emit('update:contactGroups', splitList(value)),
});

const rosterIds = computed(() => new Set(props.roster.map((p) => p.id)));
const manualContact = ref('');

function onRestrictChange(event: Event): void {
  emit('update:restricted', (event.target as HTMLInputElement).checked);
}

function onContactChange(id: string, event: Event): void {
  const next = new Set(props.contacts);
  if ((event.target as HTMLInputElement).checked) next.add(id);
  else next.delete(id);
  emit('update:contacts', [...next]);
}

function addManualContact(): void {
  const id = manualContact.value.trim();
  if (!id) return;
  emit('update:contacts', [...new Set([...props.contacts, id])]);
  manualContact.value = '';
}

function removeContact(id: string): void {
  emit(
    'update:contacts',
    props.contacts.filter((contact) => contact !== id),
  );
}

const manualContacts = computed(() => props.contacts.filter((id) => !rosterIds.value.has(id)));
</script>

<template>
  <div class="flex flex-col gap-2 rounded-md border border-line p-2">
    <label class="flex items-center gap-2 text-xs">
      <input
        type="checkbox"
        data-test="restrict-toggle"
        :checked="restricted"
        @change="onRestrictChange"
      />
      Restrict outbound contacts
    </label>
    <label class="flex flex-col gap-1">
      <span class="text-xs text-faint">Groups (comma-separated)</span>
      <input
        v-model="groupsText"
        data-test="groups-input"
        class="rounded border border-line bg-surface px-2 py-1"
      />
    </label>
    <template v-if="restricted">
      <div class="flex flex-col gap-1">
        <span class="text-xs text-faint">Contacts</span>
        <label v-for="p in roster" :key="p.id" class="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            :data-test="`contact-${p.id}`"
            :checked="contacts.includes(p.id)"
            @change="onContactChange(p.id, $event)"
          />
          {{ p.name }} <span class="text-faint">({{ p.id }})</span>
        </label>
        <div class="flex gap-1">
          <input
            v-model="manualContact"
            data-test="contact-id-input"
            placeholder="Participant id"
            class="min-w-0 flex-1 rounded border border-line bg-surface px-2 py-1"
          />
          <button
            type="button"
            data-test="add-contact"
            class="rounded border border-line px-2 py-1 text-xs"
            @click="addManualContact"
          >
            Add
          </button>
        </div>
        <div v-if="manualContacts.length" class="flex flex-wrap gap-1">
          <button
            v-for="id in manualContacts"
            :key="id"
            type="button"
            data-test="manual-contact"
            class="rounded bg-surface px-1.5 py-0.5 text-[10px] text-muted"
            @click="removeContact(id)"
          >
            {{ id }} ×
          </button>
        </div>
      </div>
      <label class="flex flex-col gap-1">
        <span class="text-xs text-faint">Contact groups (comma-separated)</span>
        <input
          v-model="contactGroupsText"
          data-test="contact-groups-input"
          class="rounded border border-line bg-surface px-2 py-1"
        />
      </label>
    </template>
  </div>
</template>
