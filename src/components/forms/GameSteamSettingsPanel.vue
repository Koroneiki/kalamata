<script setup lang="ts">
import type { generateSteamSettings } from '@/api/steam-settings'
import { Button } from '@/components/ui/button'

defineProps<{
  gbeInstalled: boolean
  disabled: boolean
  generating: boolean
  result?: Awaited<ReturnType<typeof generateSteamSettings>>
  error?: string
}>()
const emit = defineEmits<{ generate: [] }>()
const statsLabels = {
  generated: 'Stats generated.',
  retained: 'Existing stats kept.',
  unavailable: 'No stats file was generated.',
}
</script>

<template>
  <section
    class="border-border space-y-3 border-t pt-4"
    :aria-busy="generating"
  >
    <div>
      <h3 class="text-sm font-medium">Steam settings</h3>
      <p class="text-muted-foreground mt-1 text-sm">
        Generates <code>_ColdClient/steam_settings</code> and keeps your saved
        INI settings.
      </p>
    </div>
    <p v-if="!gbeInstalled" class="text-muted-foreground text-sm">
      Install GBE Fork in Settings to generate Steam settings.
    </p>
    <Button
      type="button"
      size="sm"
      :disabled="disabled || !gbeInstalled"
      @click="emit('generate')"
    >
      {{ generating ? 'Generating…' : 'Generate Steam Settings' }}
    </Button>
    <p v-if="error" class="text-destructive text-sm" role="alert">
      {{ error }}
    </p>
    <div
      v-else-if="result && !generating"
      class="space-y-1 text-sm"
      role="status"
    >
      <p>Steam settings generated. {{ statsLabels[result.stats] }}</p>
      <ul
        v-if="result.warnings.length"
        class="text-muted-foreground list-disc space-y-1 pl-4"
      >
        <li v-for="warning in result.warnings" :key="warning">
          {{ warning }}
        </li>
      </ul>
    </div>
  </section>
</template>
