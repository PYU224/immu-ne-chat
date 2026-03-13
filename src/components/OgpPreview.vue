<template>
  <div class="ogp-card" @click="openUrl">
    <img
      v-if="ogp.image && !imgErr"
      :src="ogp.image"
      class="ogp-image"
      @error="imgErr = true"
    />
    <div class="ogp-body">
      <div v-if="ogp.siteName" class="ogp-site">{{ ogp.siteName }}</div>
      <div v-if="ogp.title" class="ogp-title">{{ ogp.title }}</div>
      <div v-if="ogp.description" class="ogp-desc">{{ ogp.description }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import type { OgpData } from '@/services/ogpService'

const props = defineProps<{ ogp: OgpData }>()
const imgErr = ref(false)

function openUrl() {
  window.open(props.ogp.url, '_blank')
}
</script>

<style scoped>
.ogp-card {
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(0,0,0,0.13);
  border-radius: 10px;
  overflow: hidden;
  margin-top: 6px;
  background: rgba(255,255,255,0.85);
  cursor: pointer;
  max-width: 100%;
  transition: opacity 0.15s;
}
.ogp-card:active { opacity: 0.75; }
.ogp-image {
  width: 100%;
  max-height: 150px;
  object-fit: cover;
  display: block;
}
.ogp-body {
  padding: 8px 10px 9px;
}
.ogp-site {
  font-size: 0.68rem;
  color: #6b7280;
  margin-bottom: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  text-transform: lowercase;
}
.ogp-title {
  font-size: 0.83rem;
  font-weight: 600;
  line-height: 1.35;
  color: #111;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.ogp-desc {
  font-size: 0.74rem;
  color: #6b7280;
  margin-top: 3px;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
</style>
