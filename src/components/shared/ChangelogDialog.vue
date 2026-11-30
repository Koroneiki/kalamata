<script setup lang="ts">
import markdownit from 'markdown-it'
import { onMounted, ref } from 'vue'

import { openExternalUrl } from '@/api/settings'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { appToast } from '@/lib/toast'
import { claimChangelogVersion } from '@/utils/changelog-version'
import changelog from '../../../CHANGELOG.md?raw'
import { version } from '../../../package.json'

// Render the bundled Markdown with raw HTML disabled. The dialog supplies the title.
const releaseNotes = markdownit({ html: false }).render(
  changelog.replace(/^# Changelog\r?\n/, ''),
)
const open = ref(false)

onMounted(() => {
  open.value = claimChangelogVersion(version)
})

async function openReleaseLink(event: MouseEvent) {
  if (!(event.target instanceof Element)) return
  const link = event.target.closest<HTMLAnchorElement>('a[href]')
  if (!link) return

  event.preventDefault()
  try {
    await openExternalUrl(link.href)
  } catch {
    appToast.error('Could not open the changelog link.')
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <!-- The Settings route supplies the manual trigger for this same dialog. -->
    <slot />

    <DialogContent class="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-2xl">
      <DialogHeader class="shrink-0 pr-6 text-left">
        <DialogTitle>Changelog</DialogTitle>
        <DialogDescription>Kalamata release history</DialogDescription>
      </DialogHeader>

      <div
        class="release-notes text-muted-foreground focus-visible:outline-ring min-h-0 min-w-0 overflow-y-auto overscroll-contain pr-2 text-sm wrap-anywhere"
        role="region"
        aria-label="Release notes"
        tabindex="0"
        @click="openReleaseLink"
        v-html="releaseNotes"
      />
    </DialogContent>
  </Dialog>
</template>

<style scoped>
@reference '../../assets/index.css';

.release-notes :deep(h2) {
  @apply text-foreground mb-2 text-lg font-semibold;
}

.release-notes :deep(h2:not(:first-child)) {
  @apply border-border mt-5 border-t pt-5;
}

.release-notes :deep(h3) {
  @apply text-foreground mt-4 mb-1 font-medium;
}

.release-notes :deep(p + p) {
  @apply mt-1;
}

.release-notes :deep(ul) {
  @apply list-disc space-y-1 pl-5;
}

.release-notes :deep(strong) {
  @apply text-foreground;
}

.release-notes :deep(a) {
  @apply text-foreground underline underline-offset-2;
}
</style>
