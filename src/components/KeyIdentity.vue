<template>
  <div class="key-identity" :class="{ compact }">
    <svg class="identicon" viewBox="0 0 8 8" :width="size" :height="size" role="img"
         :aria-label="t('ui.key_pattern_label')" shape-rendering="crispEdges">
      <rect width="8" height="8" :fill="pattern.background" />
      <template v-for="(row, y) in pattern.cells" :key="y">
        <rect v-for="(on, x) in row" v-show="on" :key="x" :x="x" :y="y" width="1" height="1" :fill="pattern.foreground" />
      </template>
    </svg>
    <span v-if="!compact" class="fingerprint">{{ fingerprint }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { identicon, keyFingerprint } from '@/services/keyIdentity'

const props = withDefaults(defineProps<{ publicKey: string; size?: number; compact?: boolean }>(), { size: 28, compact: false })
const { t } = useI18n()
const pattern = computed(() => identicon(props.publicKey))
const fingerprint = computed(() => keyFingerprint(props.publicKey))
</script>

<style scoped>
.key-identity { display: inline-flex; align-items: center; gap: 8px; }
.identicon { border-radius: 4px; flex: none; box-shadow: 0 0 0 1px rgba(0,0,0,0.12); }
.fingerprint { font-family: monospace; font-size: 0.8rem; color: var(--ion-color-medium); letter-spacing: 0.02em; }
</style>
