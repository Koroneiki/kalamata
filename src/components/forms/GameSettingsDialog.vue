<script setup lang="ts">
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

defineProps<{
  open: boolean
  appName: string
  verifyDisabled: boolean
  installPathMissing?: boolean
  forgetDisabled: boolean
}>()
const emit = defineEmits<{
  'update:open': [value: boolean]
  verify: []
  forget: []
}>()
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle class="text-primary">{{ appName }}</DialogTitle>
        <DialogDescription v-if="installPathMissing">
          Reconnect the drive if it is temporarily unavailable. If the folder
          was deleted or moved, forget the saved installation to choose a new
          location. This keeps the game in your library and leaves files on disk
          untouched.
        </DialogDescription>
        <DialogDescription v-else
          >Manage installed game files.</DialogDescription
        >
      </DialogHeader>
      <div>
        <Button
          v-if="installPathMissing"
          type="button"
          size="sm"
          variant="destructive"
          :disabled="forgetDisabled"
          @click="emit('forget')"
        >
          Forget installation
        </Button>
        <Button
          v-else
          type="button"
          size="sm"
          variant="outline"
          :disabled="verifyDisabled"
          @click="emit('verify')"
        >
          Verify game files
        </Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
