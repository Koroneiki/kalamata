<script setup lang="ts">
import { ImageOff } from '@lucide/vue'
import { computed } from 'vue'
import { RouterLink, useRoute } from 'vue-router'

import { useAppSummaryQuery } from '@/composables/queries'
import { useFallbackImage } from '@/composables/use-fallback-image'
import type { LibraryEntry } from '@/types/rpc'

import {
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  useSidebar,
} from '@/components/ui/sidebar'
import SidebarUpdateDot from './SidebarUpdateDot.vue'

const props = defineProps<{
  entry: LibraryEntry
  updateAvailable: boolean
}>()

const route = useRoute()
const { setOpenMobile } = useSidebar()
const { data, error, isPending } = useAppSummaryQuery(
  computed(() => props.entry.appId),
)
const { imageUrl: iconUrl, handleImageError: handleIconError } =
  useFallbackImage(() => data.value?.iconUrls)
const name = computed(() => data.value?.name ?? `App ${props.entry.appId}`)
const tooltip = computed(() =>
  props.updateAvailable ? `${name.value} — update available` : name.value,
)
const accessibleLabel = computed(() => {
  if (!error.value) return tooltip.value
  const label = `Open app ${props.entry.appId}; Steam metadata unavailable`
  return props.updateAvailable ? `${label}; update available` : label
})
const isActive = computed(
  () =>
    route.name === 'app-details' &&
    Number(route.params.appId) === props.entry.appId,
)
</script>

<template>
  <SidebarMenuItem>
    <SidebarMenuSkeleton v-if="isPending" show-icon />
    <SidebarMenuButton v-else as-child :is-active="isActive" :tooltip="tooltip">
      <RouterLink
        class="relative"
        :to="{ name: 'app-details', params: { appId: entry.appId } }"
        :aria-current="isActive ? 'page' : undefined"
        :aria-label="accessibleLabel"
        @click="setOpenMobile(false)"
      >
        <span
          class="bg-muted text-muted-foreground grid size-4 shrink-0 place-items-center overflow-hidden rounded-sm"
        >
          <img
            v-if="iconUrl"
            class="size-full object-cover"
            :src="iconUrl"
            alt=""
            @error="handleIconError"
          />
          <ImageOff v-else class="size-3" aria-hidden="true" />
        </span>
        <span class="truncate">{{ name }}</span>
        <SidebarUpdateDot v-if="updateAvailable" />
      </RouterLink>
    </SidebarMenuButton>
  </SidebarMenuItem>
</template>
