<script setup lang="ts">
import { computed } from 'vue'

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { groupDownloadServers } from '@/utils/download-servers'

const props = defineProps<{ urls: string[] }>()
const groups = computed(() => groupDownloadServers(props.urls))
</script>

<template>
  <div class="mt-1">
    <Tooltip>
      <TooltipTrigger as-child>
        <span
          class="text-muted-foreground focus-visible:ring-ring inline-block cursor-help rounded-sm outline-none hover:underline focus-visible:ring-2"
          tabindex="0"
        >
          Download servers
        </span>
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        class="max-h-(--reka-tooltip-content-available-height) max-w-(--reka-tooltip-content-available-width) overflow-y-auto text-left text-wrap"
      >
        <ul v-if="groups.length" class="space-y-2">
          <li v-for="group in groups" :key="group.key">
            <p v-if="group.site" class="mb-1 font-semibold">{{ group.site }}</p>
            <ul class="space-y-1 font-mono">
              <li v-for="url in group.urls" :key="url" class="break-all">
                {{ url }}
              </li>
            </ul>
          </li>
        </ul>
        <p v-else>No download servers recorded.</p>
      </TooltipContent>
    </Tooltip>
  </div>
</template>
