<script setup lang="ts">
import type { ProcessStatus } from '@legion-collective/types';

defineProps<{ status: ProcessStatus }>();

const colours: Record<ProcessStatus, string> = {
  running: 'bg-accent',
  starting: 'bg-warning',
  exited: 'bg-faint',
  killed: 'bg-danger',
  abandoned: 'bg-warning',
};
const labels: Record<ProcessStatus, string> = {
  running: 'Running',
  starting: 'Starting',
  exited: 'Exited',
  killed: 'Stopped',
  abandoned: 'Abandoned',
};
</script>
<template>
  <span class="inline-flex items-center gap-1.5 font-medium text-ink">
    <span aria-hidden="true" :class="['size-2 rounded-full', colours[status]]" />
    {{ labels[status] }}
  </span>
</template>
