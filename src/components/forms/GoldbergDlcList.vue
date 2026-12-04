<script setup lang="ts">
import { computed } from 'vue'

import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { GoldbergIniFile } from '@/types/goldberg'

type Dlc = GoldbergIniFile['dlcs'][number]
const props = defineProps<{
  dlcs: Dlc[]
  changes: ReadonlyMap<string, boolean>
  disabled: boolean
}>()
const emit = defineEmits<{
  toggle: [dlcs: Dlc[], enabled: boolean]
}>()

const isEnabled = (dlc: Dlc) => props.changes.get(dlc.appId) ?? dlc.enabled
const allEnabled = computed(() => props.dlcs.every(isEnabled))
</script>

<template>
  <fieldset class="border-border min-w-0 space-y-3 rounded-md border p-4">
    <legend class="px-1 text-sm font-medium">DLC entries</legend>
    <div
      class="border-border flex items-center justify-between gap-3 border-b pb-3"
    >
      <Label for="goldberg-dlc-all">Enable all DLC entries</Label>
      <Switch
        id="goldberg-dlc-all"
        :model-value="allEnabled"
        :disabled="disabled"
        @update:model-value="emit('toggle', dlcs, $event)"
      />
    </div>
    <div
      v-for="dlc in dlcs"
      :key="dlc.appId"
      class="flex items-center justify-between gap-3"
    >
      <Label
        :for="`goldberg-dlc-${dlc.appId}`"
        class="min-w-0 truncate font-mono font-normal"
        :title="`${dlc.appId} = ${dlc.name}`"
      >
        {{ dlc.appId }} = {{ dlc.name }}
      </Label>
      <Switch
        :id="`goldberg-dlc-${dlc.appId}`"
        :model-value="isEnabled(dlc)"
        :disabled="disabled"
        class="shrink-0"
        @update:model-value="emit('toggle', [dlc], $event)"
      />
    </div>
  </fieldset>
</template>
