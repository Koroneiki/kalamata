<script setup lang="ts">
import { FolderOpen, Lock } from '@lucide/vue'
import { computed } from 'vue'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

const props = defineProps<{
  installPath: string | null
  selectedPath: string
  loading: boolean
  choosingPath: boolean
  pathError: string
}>()

defineEmits<{
  choose: []
}>()

const pathIcon = computed(() => (props.installPath ? Lock : FolderOpen))
const chooseLabel = computed(() =>
  props.choosingPath ? 'Choosing…' : 'Choose',
)
const pathParts = computed(() => {
  // Existing installs have a locked path, not a newly appended folder name.
  const start = props.installPath
    ? props.selectedPath.length
    : Math.max(
        props.selectedPath.lastIndexOf('/'),
        props.selectedPath.lastIndexOf('\\'),
      ) + 1
  return {
    base: props.selectedPath.slice(0, start),
    installDir: props.selectedPath.slice(start),
  }
})
</script>

<template>
  <section
    class="min-w-0 space-y-2"
    aria-labelledby="install-path-title"
    :aria-busy="loading"
  >
    <h3 id="install-path-title" class="text-sm font-medium">
      Install directory
    </h3>
    <div
      class="bg-muted/40 flex min-w-0 flex-col items-stretch gap-2 rounded-md border px-3 py-2 sm:flex-row sm:items-center"
    >
      <component
        :is="pathIcon"
        class="text-muted-foreground size-4 shrink-0"
        aria-hidden="true"
      />
      <div v-if="loading" class="min-w-0 flex-1" role="status">
        <Skeleton class="my-0.5 h-4 w-full max-w-sm" />
        <span class="sr-only">Loading install directory.</span>
      </div>
      <span
        v-else-if="selectedPath"
        class="min-w-0 flex-1 font-mono text-xs break-all"
        :aria-label="`Install path: ${selectedPath}`"
        >{{ pathParts.base
        }}<span class="text-primary dark:text-ring">{{
          pathParts.installDir
        }}</span></span
      >
      <span v-else class="text-muted-foreground min-w-0 flex-1 text-sm"
        >No directory selected</span
      >
      <Button
        v-if="!installPath"
        type="button"
        size="sm"
        variant="outline"
        :disabled="loading || choosingPath"
        @click="$emit('choose')"
      >
        {{ chooseLabel
        }}<span v-if="!choosingPath" class="sr-only"> install directory</span>
      </Button>
    </div>
    <p v-if="!installPath" class="text-muted-foreground text-xs">
      Choose a parent folder for Kalamata to create the game folder, or choose
      an existing folder with the game’s folder name.
    </p>
    <p v-if="pathError" class="text-destructive text-xs" role="alert">
      {{ pathError }}
    </p>
  </section>
</template>
