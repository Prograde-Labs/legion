import { computed, ref } from 'vue';
import { useLegionApi } from './useLegionApi.js';
import type { BaseParticipant } from '@legion-collective/types';

const participants = ref<BaseParticipant[]>([]);
const loading = ref(false);
/** Bumped on reset so an in-flight load cannot repopulate the store after logout. */
let generation = 0;

export interface ParticipantFilters {
  status?: 'active' | 'retired' | 'all';
  groups?: string[];
}

export function useParticipants() {
  async function load(filters: ParticipantFilters = {}): Promise<void> {
    const requestGeneration = generation;
    loading.value = true;
    try {
      const { execute } = useLegionApi();
      const args: Record<string, unknown> = {};
      if (filters.status !== undefined) args.status = filters.status;
      if (filters.groups !== undefined && filters.groups.length > 0) args.groups = filters.groups;
      const result = await execute<BaseParticipant[]>('list_participants', args);
      if (requestGeneration !== generation) return; // reset while in flight — stale identity
      participants.value = result;
    } finally {
      if (requestGeneration === generation) loading.value = false;
    }
  }
  const byId = computed(() => {
    const map = new Map<string, BaseParticipant>();
    for (const p of participants.value) map.set(p.id, p);
    return (id: string): BaseParticipant | undefined => map.get(id);
  });
  /** Drop the previous identity's roster on logout. */
  function reset(): void {
    generation += 1;
    participants.value = [];
    loading.value = false;
  }
  return {
    participants,
    loading,
    load,
    byId: (id: string): BaseParticipant | undefined => byId.value(id),
    reset,
    __resetForTests() {
      reset();
    },
    __setParticipantsForTests(list: BaseParticipant[]) {
      participants.value = list;
    },
  };
}
