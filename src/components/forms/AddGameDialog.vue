<script setup lang="ts">
import { ImageOff } from '@lucide/vue'
import { refDebounced } from '@vueuse/core'
import {
  ComboboxAnchor,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxRoot,
} from 'reka-ui'
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { useAppSearchQuery } from '@/composables/queries'
import { steamIdStringSchema } from '@/types/schemas'

const router = useRouter()
const emit = defineEmits<{ navigated: [] }>()
const open = ref(false)
const input = ref('')
const term = computed(() => input.value.trim())
const debouncedTerm = refDebounced(term, 250)
const searchEnabled = computed(
  () => open.value && !!term.value && term.value === debouncedTerm.value,
)
const { data, error, isLoading } = useAppSearchQuery(
  debouncedTerm,
  searchEnabled,
)
const matches = computed(() => (searchEnabled.value ? (data.value ?? []) : []))
const directAppId = computed(
  () => steamIdStringSchema.safeParse(term.value).data,
)
const suggestions = computed(() => {
  const appId = directAppId.value
  if (!appId) return matches.value

  // Keep the typed ID first even when Steam only returns title matches or is offline.
  const exact = matches.value.find((app) => app.appId === appId)
  return [
    exact ?? { appId, name: 'Open by App ID', thumbnailUrl: null },
    ...matches.value.filter((app) => app.appId !== appId),
  ]
})
const isSearching = computed(() => !searchEnabled.value || isLoading.value)

async function openApp(appId: number) {
  await router.push({ name: 'app-details', params: { appId } })
  emit('navigated')
  open.value = false
}

function submitAppId() {
  const appId = directAppId.value
  if (appId !== undefined) return openApp(appId)
}

watch(open, (isOpen) => {
  if (!isOpen) input.value = ''
})
</script>

<template>
  <Dialog v-model:open="open">
    <DialogTrigger as-child>
      <slot />
    </DialogTrigger>
    <DialogContent class="sm:max-w-xl" :aria-describedby="undefined">
      <form class="min-w-0" novalidate @submit.prevent="submitAppId">
        <DialogHeader>
          <DialogTitle>Add a game</DialogTitle>
        </DialogHeader>

        <ComboboxRoot
          class="mt-5"
          ignore-filter
          open-on-click
          open-on-focus
          :reset-search-term-on-blur="false"
        >
          <Label for="add-game-search">Game name or Steam App ID</Label>
          <ComboboxAnchor as-child>
            <ComboboxInput
              id="add-game-search"
              v-model="input"
              class="border-input placeholder:text-muted-foreground dark:bg-input/30 focus-visible:border-ring focus-visible:ring-ring/50 mt-2 h-9 w-full rounded-md border bg-transparent px-3 py-1 text-base shadow-xs outline-none focus-visible:ring-3 md:text-sm"
              placeholder="For example, Portal or 440"
              enterkeyhint="search"
              auto-focus
            />
          </ComboboxAnchor>
          <ComboboxContent
            v-if="term"
            position="popper"
            align="start"
            :side-offset="4"
            class="bg-popover text-popover-foreground max-h-[min(14rem,var(--reka-combobox-content-available-height))] w-(--reka-combobox-trigger-width) overflow-y-auto overscroll-contain rounded-md border p-1 shadow-md"
            aria-label="Steam search suggestions"
          >
            <ComboboxItem
              v-for="app in suggestions"
              :key="app.appId"
              :value="app.appId"
              class="data-[highlighted]:bg-sidebar-accent data-[highlighted]:text-sidebar-accent-foreground flex shrink-0 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none"
              @select.prevent="openApp(app.appId)"
            >
              <span
                class="bg-muted text-muted-foreground relative grid size-6 shrink-0 place-items-center overflow-hidden rounded-sm"
              >
                <ImageOff class="size-3" aria-hidden="true" />
                <img
                  v-if="app.thumbnailUrl"
                  :key="app.thumbnailUrl"
                  :src="app.thumbnailUrl"
                  class="absolute inset-0 size-full object-cover"
                  loading="lazy"
                  alt=""
                  @error="($event.target as HTMLImageElement).hidden = true"
                />
              </span>
              <span class="min-w-0 flex-1 wrap-anywhere">{{ app.name }}</span>
              <span class="text-muted-foreground shrink-0 text-xs tabular-nums">
                {{ app.appId }}
              </span>
            </ComboboxItem>
            <div
              class="text-muted-foreground shrink-0 px-2 py-1.5 text-sm empty:hidden"
              role="status"
            >
              <div v-if="isSearching" class="flex items-center gap-2">
                <span class="sr-only">Loading suggestions</span>
                <Skeleton class="size-6 shrink-0 rounded-sm" />
                <Skeleton class="h-4 w-2/5" />
                <Skeleton class="ml-auto h-3 w-12" />
              </div>
              <template v-else-if="error"
                >Steam Store search is unavailable.</template
              >
              <template v-else-if="!suggestions.length"
                >No matching games.</template
              >
            </div>
          </ComboboxContent>
        </ComboboxRoot>
      </form>
    </DialogContent>
  </Dialog>
</template>
