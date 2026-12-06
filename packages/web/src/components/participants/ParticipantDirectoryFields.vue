<script setup lang="ts">
import { computed } from 'vue';
import type { BaseParticipant } from '@legion-collective/types';
import TagPicker from '../common/TagPicker.vue';

const props = defineProps<{ roster: BaseParticipant[] }>();
const groups = defineModel<string[]>('groups', { required: true });
const contacts = defineModel<string[]>('contacts', { required: true });
const contactGroups = defineModel<string[]>('contactGroups', { required: true });
const restricted = defineModel<boolean>('restricted', { required: true });

const groupOptions = computed(() =>
  [
    ...new Set([
      ...props.roster.flatMap((participant) => participant.groups ?? []),
      ...groups.value,
      ...contactGroups.value,
    ]),
  ]
    .sort((a, b) => a.localeCompare(b))
    .map((group) => ({ value: group, label: group })),
);

const contactOptions = computed(() =>
  props.roster
    .map((participant) => ({
      value: participant.id,
      label: participant.name,
      tagLabel:
        participant.name === participant.id
          ? participant.id
          : `${participant.name} (${participant.id})`,
      detail: `${participant.id} · ${participant.type}${participant.status === 'retired' ? ' · retired' : ''}`,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value)),
);
</script>

<template>
  <div class="space-y-4 rounded-md border border-line p-3">
    <TagPicker
      v-model="groups"
      :options="groupOptions"
      label="Group membership"
      placeholder="Find or create a group…"
      create-label="Create group"
      empty-text="No group memberships."
    />
    <div class="space-y-3 border-t border-line pt-3">
      <label class="flex items-center gap-2 text-xs">
        <input v-model="restricted" type="checkbox" data-test="restrict-toggle" />
        Restrict outbound contacts
      </label>
      <p v-if="!restricted" class="text-xs text-muted">No outbound contact restriction.</p>
      <template v-else>
        <p v-if="!contacts.length && !contactGroups.length" class="text-xs text-muted">
          No outbound contacts are allowed by this rule.
        </p>
        <TagPicker
          v-model="contacts"
          :options="contactOptions"
          label="Outbound participants"
          placeholder="Search by name, ID, or type…"
          create-label="Add participant ID"
          case-sensitive-create
        />
        <TagPicker
          v-model="contactGroups"
          :options="groupOptions"
          label="Outbound groups"
          placeholder="Find or enter a group…"
          create-label="Add group name"
        />
      </template>
    </div>
  </div>
</template>
