<script setup lang="ts">
import { FileText } from '@lucide/vue'

import { Button } from '@/components/ui/button'
import { DialogTrigger } from '@/components/ui/dialog'
</script>

<template>
  <DialogTrigger as-child>
    <Button type="button" variant="outline" size="sm">
      <FileText aria-hidden="true" />
      Changelog
    </Button>
  </DialogTrigger>
</template>
