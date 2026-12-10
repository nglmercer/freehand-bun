<script setup lang="ts">
import type { PropType } from 'vue'

const props = defineProps({
  id: { type: String, required: true },
  heading: { type: String, required: true },
  subtitle: { type: String, required: true },
  units: { type: String, required: true },
  tone: { type: String, required: true },
  rows: {
    type: Array as PropType<{ id: string; label: string; visualLabel: string; value: number | null; formatted: string }[]>,
    required: true,
  },
  max: { type: Number, required: true },
  emptyMessage: { type: String, required: true },
})

function barWidth(value: number): string {
  return Math.min(100, (value / props.max) * 100) + '%'
}
</script>

<template>
  <figure class="chart" :class="'chart--' + tone" :aria-labelledby="id + '-title'">
    <figcaption class="chart-caption">
      <div>
        <h2 :id="id + '-title'">{{ heading }}</h2>
        <p>{{ subtitle }}</p>
      </div>
      <span class="chart-unit">{{ units }}</span>
    </figcaption>
    <ol v-if="rows.some((row) => row.value !== null)" class="chart-list">
      <li v-for="row in rows" :key="row.id" class="chart-row">
        <div class="chart-label">
          <span :title="row.label">{{ row.visualLabel }}</span>
          <strong :class="{ unknown: row.value === null }">{{ row.formatted }}</strong>
        </div>
        <div class="chart-track" :class="{ 'chart-track--missing': row.value === null }" aria-hidden="true">
          <span v-if="row.value !== null" :style="{ width: barWidth(row.value) }"
                :class="{ 'chart-zero': row.value === 0 }"></span>
        </div>
      </li>
    </ol>
    <p v-else class="chart-empty">{{ emptyMessage }}</p>
  </figure>
</template>
