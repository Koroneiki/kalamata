<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  phase: string
  percentage?: number
  remainingSeconds: number | null
}>()

const remainingTime = computed(() => {
  const seconds = props.remainingSeconds
  if (seconds === null) return null
  const minutes = String(Math.floor(seconds / 60)).padStart(2, '0')
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`
})
</script>

<template>
  <div class="flex items-baseline gap-3 leading-4">
    <h2 class="text-xs font-semibold tracking-wide">
      {{ phase }}
      <span v-if="percentage !== undefined" class="font-mono tabular-nums">
        {{ Math.floor(percentage) }}%
      </span>
    </h2>
    <span
      v-if="remainingTime"
      class="ml-auto shrink-0 font-mono text-xs font-medium tabular-nums"
      title="Estimated transfer time; excludes installation"
    >
      <span class="sr-only">Estimated download time remaining:</span>
      {{ remainingTime }}
      <span class="text-muted-foreground font-sans" aria-hidden="true">
        REMAINING
      </span>
    </span>
  </div>
</template>
