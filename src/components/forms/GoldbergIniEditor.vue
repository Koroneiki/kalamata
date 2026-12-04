<script setup lang="ts">
import { useMutation, useQuery, useQueryCache } from '@pinia/colada'
import {
  useDocumentVisibility,
  useEventListener,
  useIntervalFn,
} from '@vueuse/core'
import {
  computed,
  onBeforeUnmount,
  reactive,
  ref,
  shallowRef,
  watch,
} from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'

import { getGoldbergIni, saveGoldbergIni } from '@/api/steam-settings'
import GoldbergDlcList from '@/components/forms/GoldbergDlcList.vue'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { goldbergIniQueryKey } from '@/composables/queries'
import { goldbergIniPathSchema, type GoldbergIniFile } from '@/types/goldberg'

const props = defineProps<{
  appId: number
  disabled: boolean
  canGenerate: boolean
}>()
const blocked = defineModel<boolean>('blocked', { required: true })
const cache = useQueryCache()
const queryKey = goldbergIniQueryKey(props.appId)
const queryFilter = { key: queryKey, exact: true }
const {
  data: files,
  error,
  isLoading,
  refetch,
} = useQuery({
  key: queryKey,
  query: () => getGoldbergIni(props.appId),
  enabled: () => !props.disabled,
})
const selectedPath = ref('')
const draftFile = shallowRef<GoldbergIniFile>()
const changes = reactive(new Map<number, string>())
const dlcChanges = reactive(new Map<string, boolean>())
const file = computed(
  () =>
    draftFile.value ??
    files.value?.find(({ path }) => path === selectedPath.value) ??
    files.value?.[0],
)
watch(
  file,
  (current) => {
    if (current && !selectedPath.value) selectedPath.value = current.path
  },
  { immediate: true },
)
const dirty = computed(() => changes.size + dlcChanges.size > 0)
const discardOpen = ref(false)
let resolveDiscard: ((discard: boolean) => void) | undefined

const {
  mutate: save,
  error: saveError,
  isLoading: saving,
  status: saveStatus,
  reset: resetSave,
} = useMutation({
  mutation: saveGoldbergIni,
  onSuccess(saved) {
    cache.setQueryData<GoldbergIniFile[]>(queryKey, (previous) =>
      (previous ?? [saved]).map((item) =>
        item.path === saved.path ? saved : item,
      ),
    )
    clearDraft()
  },
})
const inputsDisabled = computed(() => props.disabled || saving.value)
const canSave = computed(
  () => dirty.value && !isLoading.value && !inputsDisabled.value,
)
watch(
  () => dirty.value || saving.value,
  (value) => {
    blocked.value = value
  },
  { immediate: true, flush: 'sync' },
)
const visibility = useDocumentVisibility()
const canRefresh = computed(
  () => !inputsDisabled.value && visibility.value === 'visible',
)
const refreshTimer = useIntervalFn(() => void refetch(), 3000, {
  immediate: false,
})
watch(
  canRefresh,
  (enabled) => {
    if (enabled) {
      void refetch()
      refreshTimer.resume()
    } else {
      cache.cancelQueries(queryFilter)
      refreshTimer.pause()
    }
  },
  { immediate: true },
)

function confirmLeave() {
  if (saving.value || discardOpen.value) return false
  if (!dirty.value) return true
  discardOpen.value = true
  return new Promise<boolean>((resolve) => {
    resolveDiscard = resolve
  })
}

function closeDiscard(discard: boolean) {
  discardOpen.value = false
  resolveDiscard?.(discard)
  resolveDiscard = undefined
}

onBeforeRouteLeave(confirmLeave)
onBeforeRouteUpdate(
  (to, from) => to.params.appId === from.params.appId || confirmLeave(),
)
onBeforeUnmount(() => {
  closeDiscard(false)
  blocked.value = false
})
useEventListener(window, 'beforeunload', (event) => {
  if (!dirty.value && !saving.value) return
  event.preventDefault()
  event.returnValue = true
})
defineExpose({ confirmLeave })

function clearDraft() {
  changes.clear()
  dlcChanges.clear()
  draftFile.value = undefined
}

function edit(line: number, original: string, value: string) {
  resetSave()
  if (value === original) changes.delete(line)
  else changes.set(line, value)
  // Keep the revision and line numbers the user edited, even if a refetch completes.
  draftFile.value = dirty.value ? file.value : undefined
}

function toggleDlcs(dlcs: GoldbergIniFile['dlcs'], enabled: boolean) {
  resetSave()
  for (const dlc of dlcs) {
    if (dlc.enabled === enabled) dlcChanges.delete(dlc.appId)
    else dlcChanges.set(dlc.appId, enabled)
  }
  draftFile.value = dirty.value ? file.value : undefined
}

async function selectFile(path: string | undefined) {
  if (!path || path === file.value?.path) return
  if (!(await confirmLeave())) return
  clearDraft()
  resetSave()
  selectedPath.value = path
}

async function reload() {
  if (!(await confirmLeave())) return
  clearDraft()
  resetSave()
  await refetch()
}

function submit() {
  const current = file.value
  if (!current || !canSave.value) return
  save({
    appId: props.appId,
    path: current.path,
    revision: current.revision,
    edits: [
      ...Array.from(changes, ([line, value]) => ({ line, value })),
      ...Array.from(dlcChanges, ([appId, enabled]) => ({ appId, enabled })),
    ],
  })
}
</script>

<template>
  <section
    class="border-border space-y-4 border-t pt-4"
    aria-labelledby="goldberg-ini-heading"
  >
    <h3 id="goldberg-ini-heading" class="text-sm font-semibold">
      INI configuration
    </h3>
    <p
      v-if="(isLoading || disabled) && !files"
      class="text-muted-foreground text-sm"
      role="status"
    >
      {{
        disabled
          ? 'Waiting for the game operation to finish…'
          : 'Loading configuration…'
      }}
    </p>
    <div v-else-if="error && !files" class="space-y-2">
      <p class="text-destructive text-sm" role="alert">{{ error.message }}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        :disabled="disabled"
        @click="reload"
        >Retry</Button
      >
    </div>
    <p v-else-if="!file" class="text-muted-foreground text-sm">
      {{
        canGenerate
          ? 'No INI files found. Generate Steam Settings to create them.'
          : 'No INI files found for this game.'
      }}
    </p>
    <template v-else>
      <div class="grid max-w-md gap-2">
        <Label for="goldberg-ini-file">Configuration file</Label>
        <Select
          :model-value="file.path"
          :disabled="saving"
          @update:model-value="
            selectFile(goldbergIniPathSchema.safeParse($event).data)
          "
        >
          <SelectTrigger
            id="goldberg-ini-file"
            class="w-full font-mono text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="item in files"
              :key="item.path"
              :value="item.path"
              class="font-mono text-xs"
            >
              {{ item.path }}
            </SelectItem>
          </SelectContent>
        </Select>
      </div>
      <form class="space-y-4" :aria-busy="saving" @submit.prevent="submit">
        <div class="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" :disabled="!canSave">
            {{ saving ? 'Saving…' : 'Save changes' }}
          </Button>
          <span v-if="dirty" class="text-muted-foreground text-sm"
            >Unsaved changes</span
          >
          <span
            v-else-if="saveStatus === 'success'"
            class="text-muted-foreground text-sm"
            role="status"
            >Changes saved.</span
          >
        </div>
        <p
          v-if="saveError || error"
          class="text-destructive text-sm"
          role="alert"
        >
          {{ saveError?.message ?? error?.message }}
          <Button
            type="button"
            size="sm"
            variant="link"
            :disabled="inputsDisabled"
            @click="reload"
          >
            Reload file
          </Button>
        </p>
        <GoldbergDlcList
          v-if="file.dlcs.length"
          :dlcs="file.dlcs"
          :changes="dlcChanges"
          :disabled="inputsDisabled"
          @toggle="toggleDlcs"
        />
        <fieldset
          v-for="(section, index) in file.sections"
          :key="index"
          class="border-border min-w-0 space-y-4 rounded-md border p-4"
        >
          <legend
            v-if="section.name"
            class="text-foreground max-w-full px-1 font-mono text-sm font-medium wrap-break-word"
          >
            {{ section.name }}
          </legend>
          <p
            v-if="section.comments.length"
            class="text-muted-foreground text-sm wrap-break-word whitespace-pre-line"
          >
            {{ section.comments.join('\n') }}
          </p>
          <div class="grid gap-4 lg:grid-cols-2">
            <div
              v-for="field in section.fields"
              :key="field.line"
              class="min-w-0 space-y-1.5"
            >
              <Label
                :for="`goldberg-ini-${field.line}`"
                class="font-mono wrap-break-word"
                >{{ field.key }}</Label
              >
              <p
                v-if="field.comments.length"
                :id="`goldberg-ini-help-${field.line}`"
                class="text-muted-foreground text-sm wrap-break-word whitespace-pre-line"
              >
                {{ field.comments.join('\n') }}
              </p>
              <Input
                :id="`goldberg-ini-${field.line}`"
                :aria-describedby="
                  field.comments.length
                    ? `goldberg-ini-help-${field.line}`
                    : undefined
                "
                :model-value="changes.get(field.line) ?? field.value"
                :disabled="inputsDisabled"
                autocomplete="off"
                spellcheck="false"
                class="font-mono"
                @update:model-value="
                  edit(field.line, field.value, String($event))
                "
              />
            </div>
          </div>
        </fieldset>
        <Button type="submit" size="sm" :disabled="!canSave">
          {{ saving ? 'Saving…' : 'Save changes' }}
        </Button>
      </form>
    </template>
  </section>

  <Dialog
    :open="discardOpen"
    @update:open="
      (open) => {
        if (!open) closeDiscard(false)
      }
    "
  >
    <DialogContent :show-close-button="false">
      <DialogHeader>
        <DialogTitle>Discard unsaved changes?</DialogTitle>
        <DialogDescription
          >Your changes to this INI file haven’t been saved.</DialogDescription
        >
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" @click="closeDiscard(false)"
          >Stay</Button
        >
        <Button type="button" variant="destructive" @click="closeDiscard(true)"
          >Discard changes</Button
        >
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
