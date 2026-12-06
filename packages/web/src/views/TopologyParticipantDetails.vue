<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { normalizeToolPolicy } from '@legion-collective/types';
import type { BaseParticipant, ParticipantConfig } from '@legion-collective/types';
import { useLegionApi } from '../composables/useLegionApi.js';
import { useToolAccess } from '../composables/useToolAccess.js';
import TypeBadge from '../components/common/TypeBadge.vue';

const props = defineProps<{ participant: BaseParticipant }>();
const { execute } = useLegionApi();
const toolAccess = useToolAccess();
const canInspect = computed(() => toolAccess.can('get_participant') === 'auto');
const profile = ref<ParticipantConfig | null>(null);
const loading = ref(false);

watch(
  [() => props.participant.id, canInspect],
  async ([id, allowed], _, onCleanup) => {
    let current = true;
    onCleanup(() => {
      current = false;
    });
    profile.value = null;
    loading.value = allowed;
    if (!allowed) return;
    try {
      const result = await execute<ParticipantConfig>('get_participant', { id });
      if (current) profile.value = result;
    } catch {
      // Roster visibility does not guarantee access to the full configuration.
    } finally {
      if (current) loading.value = false;
    }
  },
  { immediate: true },
);

const middleware = computed(() =>
  [
    ...new Set(
      (props.participant.middleware ?? [])
        .filter((item) => item.enabled !== false)
        .map((item) => item.type),
    ),
  ].sort(),
);
const tools = computed(() =>
  Object.entries(profile.value?.tools ?? {}).sort(([a], [b]) => a.localeCompare(b)),
);
</script>

<template>
  <div class="space-y-3 text-xs">
    <div class="flex flex-wrap items-center gap-2 text-muted">
      <TypeBadge :type="participant.type" />
      <span>{{ participant.status ?? 'active' }}</span>
      <span v-if="profile?.type === 'agent'" class="break-all font-mono">
        {{ profile.model.model }}
      </span>
      <span v-else-if="profile?.type === 'service'" class="break-all font-mono">{{
        profile.module
      }}</span>
    </div>
    <dl class="grid gap-3 sm:grid-cols-2">
      <div>
        <dt class="font-medium text-ink">Groups</dt>
        <dd class="mt-1 break-words text-muted">
          {{ participant.groups?.join(', ') || 'Ungrouped' }}
        </dd>
      </div>
      <div>
        <dt class="font-medium text-ink">Enabled middleware</dt>
        <dd class="mt-1 break-words text-muted">{{ middleware.join(', ') || 'None' }}</dd>
      </div>
      <div v-if="profile" class="sm:col-span-2">
        <dt class="font-medium text-ink">Configured outbound contacts</dt>
        <dd class="mt-1 break-words text-muted">
          <template v-if="profile.contacts !== undefined || profile.contactGroups !== undefined">
            <div
              v-if="profile.contacts?.length || profile.contactGroups?.length"
              class="flex flex-wrap items-center gap-2"
            >
              <span class="rounded border border-line px-2 py-1 font-medium text-ink">
                {{ participant.name }}
              </span>
              <span aria-hidden="true" class="text-base text-accent">→</span>
              <ul aria-label="Allowed targets" class="flex flex-wrap gap-1.5">
                <li
                  v-for="id in profile.contacts"
                  :key="`participant:${id}`"
                  class="rounded border border-line px-2 py-1"
                >
                  Participant: <code class="break-all text-ink">{{ id }}</code>
                </li>
                <li
                  v-for="group in profile.contactGroups"
                  :key="`group:${group}`"
                  class="rounded border border-line px-2 py-1"
                >
                  Group: <span class="break-all text-ink">{{ group }}</span>
                </li>
              </ul>
            </div>
            <p v-if="!profile.contacts?.length && !profile.contactGroups?.length">
              No contacts allowed by this rule.
            </p>
          </template>
          <p v-else>No outbound contact restriction.</p>
        </dd>
      </div>
    </dl>
    <details v-if="profile" class="rounded border border-line p-2">
      <summary class="cursor-pointer font-medium text-ink">
        Configured tools · {{ tools.length }}
      </summary>
      <ul v-if="tools.length" class="mt-2 flex flex-wrap gap-1.5">
        <li
          v-for="[name, policy] in tools"
          :key="name"
          class="break-all rounded border border-line px-2 py-1 text-muted"
        >
          <code>{{ name }}</code
          ><span v-if="normalizeToolPolicy(policy)?.policy === 'requires_approval'">
            · approval</span
          >
        </li>
      </ul>
      <p v-else class="mt-2 text-muted">No tools configured.</p>
    </details>
    <p v-else-if="loading" role="status" class="text-muted">Loading tools and contacts…</p>
    <p v-else class="text-muted">Configured tools and contacts are unavailable.</p>
  </div>
</template>
