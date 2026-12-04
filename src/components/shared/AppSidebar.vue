<script setup lang="ts">
import {
  Download,
  House,
  Library,
  Plus,
  RefreshCw,
  Settings,
} from '@lucide/vue'
import { useMediaQuery } from '@vueuse/core'
import { computed, watch } from 'vue'
import { RouterLink, useRoute } from 'vue-router'

import appIcon from '../../../assets/icon.svg'
import AddGameDialog from '@/components/forms/AddGameDialog.vue'
import {
  useApplicationUpdateQuery,
  useLibraryQuery,
} from '@/composables/queries'
import { useAvailableUpdates } from '@/composables/use-available-updates'
import { useOperationStore } from '@/stores/operation'

import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarSeparator,
  useSidebar,
} from '@/components/ui/sidebar'
import LibrarySidebarItem from './LibrarySidebarItem.vue'
import AppSidebarRail from './AppSidebarRail.vue'
import SidebarUpdateDot from './SidebarUpdateDot.vue'

const route = useRoute()
const { open, setOpenMobile } = useSidebar()
const compactWindow = useMediaQuery('(max-width: 976px)')
let restoreExpandedAfterCompact = false
let applyingResponsiveState = false
const {
  data: library,
  error: libraryError,
  isPending,
  refetch,
} = useLibraryQuery()
const { data: applicationUpdate } = useApplicationUpdateQuery()
const settingsLabel = computed(() =>
  applicationUpdate.value?.availableVersion
    ? 'Settings — Kalamata update available'
    : 'Settings',
)
const { candidates } = useAvailableUpdates()
const operation = useOperationStore()
// Match the Available Updates list, which hides games already in Downloads.
const gameUpdateIds = computed(
  () =>
    new Set(
      candidates.value
        .filter(({ app }) => !operation.isAppInDownloads(app.appId))
        .map(({ app }) => app.appId),
    ),
)

watch(
  () => route.fullPath,
  () => setOpenMobile(false),
)

watch(
  open,
  () => {
    if (compactWindow.value && !applyingResponsiveState) {
      restoreExpandedAfterCompact = false
    }
  },
  { flush: 'sync' },
)

watch(
  compactWindow,
  (compact) => {
    if (compact) {
      restoreExpandedAfterCompact = open.value
      if (!open.value) return
      applyingResponsiveState = true
      open.value = false
      applyingResponsiveState = false
    } else if (restoreExpandedAfterCompact) {
      restoreExpandedAfterCompact = false
      applyingResponsiveState = true
      open.value = true
      applyingResponsiveState = false
    }
  },
  { flush: 'sync', immediate: true },
)
</script>

<template>
  <Sidebar collapsible="icon">
    <SidebarHeader class="pb-0">
      <div
        class="text-sidebar-foreground flex h-8 items-center gap-2 px-2 text-sm font-semibold tracking-tight"
      >
        <img :src="appIcon" alt="" class="size-6 shrink-0" />
        <span class="group-data-[collapsible=icon]:hidden">Kalamata</span>
      </div>
      <SidebarSeparator class="-translate-y-px" />
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            as-child
            :is-active="route.name === 'home'"
            tooltip="Home"
          >
            <RouterLink
              to="/"
              :aria-current="route.name === 'home' ? 'page' : undefined"
              @click="setOpenMobile(false)"
            >
              <House aria-hidden="true" />
              <span>Home</span>
            </RouterLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            as-child
            :is-active="route.name === 'downloads'"
            tooltip="Downloads"
          >
            <RouterLink
              :to="{ name: 'downloads' }"
              :aria-current="route.name === 'downloads' ? 'page' : undefined"
              @click="setOpenMobile(false)"
            >
              <Download aria-hidden="true" />
              <span>Downloads</span>
            </RouterLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            as-child
            :is-active="route.name === 'settings'"
            :tooltip="settingsLabel"
          >
            <RouterLink
              class="relative"
              :to="{ name: 'settings' }"
              :aria-current="route.name === 'settings' ? 'page' : undefined"
              :aria-label="settingsLabel"
              @click="setOpenMobile(false)"
            >
              <Settings aria-hidden="true" />
              <span class="truncate">Settings</span>
              <SidebarUpdateDot v-if="applicationUpdate?.availableVersion" />
            </RouterLink>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      <SidebarSeparator />
    </SidebarHeader>

    <SidebarContent class="group-data-[collapsible=icon]:overflow-y-auto">
      <SidebarGroup class="min-h-0 flex-1">
        <SidebarGroupLabel>Library</SidebarGroupLabel>
        <SidebarGroupContent>
          <SidebarMenu aria-label="Library">
            <template v-if="isPending">
              <SidebarMenuItem v-for="index in 3" :key="index">
                <SidebarMenuSkeleton show-icon />
              </SidebarMenuItem>
            </template>

            <SidebarMenuItem v-else-if="libraryError">
              <SidebarMenuButton
                tooltip="Retry loading library"
                @click="refetch()"
              >
                <RefreshCw aria-hidden="true" />
                <span>Retry loading library</span>
              </SidebarMenuButton>
            </SidebarMenuItem>

            <template v-else-if="library?.length">
              <LibrarySidebarItem
                v-for="entry in library"
                :key="entry.appId"
                :entry="entry"
                :update-available="gameUpdateIds.has(entry.appId)"
              />
            </template>

            <SidebarMenuItem v-else>
              <SidebarMenuButton as-child tooltip="No games in library">
                <span aria-disabled="true">
                  <Library aria-hidden="true" />
                  <span>No games in library</span>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroupContent>
      </SidebarGroup>
    </SidebarContent>

    <SidebarFooter class="pt-0">
      <SidebarSeparator />
      <SidebarMenu>
        <SidebarMenuItem>
          <AddGameDialog @navigated="setOpenMobile(false)">
            <SidebarMenuButton tooltip="Add a game">
              <Plus aria-hidden="true" />
              <span>Add a game</span>
            </SidebarMenuButton>
          </AddGameDialog>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
    <AppSidebarRail />
  </Sidebar>
</template>
