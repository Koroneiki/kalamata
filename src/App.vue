<script setup lang="ts">
import { ConfigProvider } from 'reka-ui'
import { computed, watch } from 'vue'
import { RouterView } from 'vue-router'
import 'vue-sonner/style.css'

import AppHeader from '@/components/shared/AppHeader.vue'
import AppSidebar from '@/components/shared/AppSidebar.vue'
import ChangelogDialog from '@/components/shared/ChangelogDialog.vue'
import HubcapQuotaDialog from '@/components/shared/HubcapQuotaDialog.vue'
import { Button } from '@/components/ui/button'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { useOperationToasts } from '@/composables/use-operation-toasts'
import { useOperationStore } from '@/stores/operation'
import { useAvailableUpdates } from '@/composables/use-available-updates'
import { useSidebarResize } from '@/composables/use-sidebar-resize'
import { useLibraryPreparation } from '@/composables/use-library-preparation'

const operation = useOperationStore()
const availableUpdates = useAvailableUpdates()
useLibraryPreparation(computed(() => operation.initialized))
useOperationToasts()
const { sidebarWidth } = useSidebarResize()

watch(
  () => operation.initialized,
  (initialized) => {
    if (initialized) void availableUpdates.refreshAll()
  },
  { immediate: true },
)

watch(
  () => operation.state,
  (state, previous) => {
    if (
      state.status !== 'completed' ||
      (previous?.status === 'completed' && previous.appId === state.appId)
    )
      return
    queueMicrotask(() => void availableUpdates.syncApp(state.appId))
  },
  { flush: 'sync' },
)
</script>

<template>
  <ConfigProvider :scroll-body="false">
    <main
      v-if="!operation.initialized"
      class="grid min-h-screen place-items-center p-6"
    >
      <div class="max-w-sm text-center">
        <h1 class="text-lg font-semibold">Connecting to Kalamata</h1>
        <p
          v-if="operation.initializationError"
          class="text-destructive mt-2 text-sm"
          role="alert"
        >
          {{ operation.initializationError }}
        </p>
        <p v-else class="text-muted-foreground mt-2 text-sm">
          Loading the current download state…
        </p>
        <Button
          v-if="operation.initializationError"
          class="mt-4"
          type="button"
          variant="outline"
          @click="operation.initialize()"
        >
          Retry
        </Button>
      </div>
    </main>
    <ChangelogDialog v-else>
      <SidebarProvider
        class="h-svh min-h-0 overflow-hidden"
        :style="{
          '--sidebar-width': `min(${sidebarWidth}px, calc(100vw - 3rem))`,
        }"
      >
        <AppSidebar />
        <SidebarInset class="@container min-w-0">
          <AppHeader />
          <div
            class="min-h-0 flex-1 scrollbar-gutter-stable overflow-x-hidden overflow-y-auto"
          >
            <div
              class="app-scroll-content flex min-h-full flex-col [--app-page-padding:--spacing(4)] sm:[--app-page-padding:--spacing(8)]"
            >
              <RouterView />
            </div>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </ChangelogDialog>
    <Toaster
      class="notification-toaster"
      position="bottom-right"
      close-button
      :offset="{ bottom: 20, right: 20 }"
      :gap="10"
    />
    <HubcapQuotaDialog />
  </ConfigProvider>
</template>

<style scoped>
.app-scroll-content {
  /* Let the native gutter cover trailing page padding, never page content. */
  inline-size: min(100cqi, calc(100% + var(--app-page-padding)));
}
</style>
