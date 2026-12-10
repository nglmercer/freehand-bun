<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import MetricChart from './MetricChart.vue'
import { parseReport, type ModelResult, type Report } from './report'

const report = shallowRef<Report | null>(null)
const source = ref('')
const loading = ref(true)
const error = ref('')
const selectedModel = ref('')
const selectedTask = ref('')
const selectedSort = ref<'quality' | 'speed' | 'cost' | 'name'>('quality')
const importControl = ref<HTMLInputElement | null>(null)
const main = ref<HTMLElement | null>(null)
let importGeneration = 0

function resetFilters(): void {
  selectedModel.value = ''
  selectedTask.value = ''
  selectedSort.value = 'quality'
}

function showReport(data: unknown, from: string): void {
  const nextReport = parseReport(data)
  resetFilters()
  report.value = nextReport
  source.value = from
  error.value = ''
}

onMounted(async () => {
  const generation = importGeneration
  try {
    const response = await fetch(import.meta.env.BASE_URL + 'leaderboard.json', { cache: 'no-store' })
    if (generation !== importGeneration || response.status === 404) return
    if (!response.ok) throw new Error('The export could not be read (HTTP ' + response.status + ').')
    // Vite or a static host may return its HTML fallback with HTTP 200.
    if (response.headers.get('content-type')?.includes('text/html')) return
    const data = await response.json()
    if (generation === importGeneration) showReport(data, 'leaderboard.json')
  } catch (cause) {
    if (generation === importGeneration) {
      error.value = 'Could not load leaderboard.json. ' + (cause instanceof Error ? cause.message : '')
    }
  } finally {
    if (generation === importGeneration) loading.value = false
  }
})

async function importReport(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.item(0)
  input.value = ''
  if (!file) return
  const generation = ++importGeneration
  loading.value = false
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error('Choose a JSON file smaller than 20 MB.')
    const data: unknown = JSON.parse(await file.text())
    if (generation === importGeneration) {
      showReport(data, file.name)
      await nextTick()
      if (generation === importGeneration) main.value?.focus()
    }
  } catch (cause) {
    if (generation === importGeneration) {
      error.value = 'Could not import report. ' + (cause instanceof Error ? cause.message : '')
    }
  }
}

const modelOptions = computed(() => (report.value?.models ?? [])
  .filter((row) => row.attempts > 0 || (row.excluded ?? 0) > 0))
const hasResults = computed(() => modelOptions.value.some(row => row.attempts > 0))
const allTasks = computed(() => report.value?.suite.tasks ?? [])
const currentTask = computed(() => allTasks.value.find((task) => task.id === selectedTask.value))
const taskRows = computed(() => currentTask.value ? [currentTask.value] : allTasks.value)
const attemptCount = computed(() => modelOptions.value.reduce((sum, row) => sum + row.attempts + (row.excluded ?? 0), 0))
const comparableCount = computed(() => modelOptions.value.filter((row) => row.ranked).length)
const excludedCount = computed(() => modelOptions.value.reduce((sum, row) => sum + (row.excluded ?? 0), 0))
const hasUnranked = computed(() => modelOptions.value.some((row) => !row.ranked))
watch(selectedTask, (task) => { if (task && selectedSort.value === "cost") selectedSort.value = "quality" })
const comparisonTitle = computed(() => currentTask.value ? currentTask.value.title : 'Compare models')
const comparisonNote = computed(() => currentTask.value
  ? currentTask.value.category + ' · Results for one task'
  : 'Same tasks. Same harness. Three separate measures.')
const dateStamp = computed(() => report.value ? new Intl.DateTimeFormat('en', {
  year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
}).format(new Date(report.value.generatedAt)) : '')

function modelResult(model: ModelResult) {
  const detail = currentTask.value ? model.byTask.find((row) => row.taskId === currentTask.value?.id) : undefined
  return {
    ...model,
    visualLabel: model.label,
    passed: currentTask.value ? detail?.passed ?? 0 : model.passed,
    attempts: currentTask.value ? detail?.attempts ?? 0 : model.attempts,
    passRate: currentTask.value ? detail?.attempts ? detail.passed / detail.attempts : null : model.passRate,
    medianMs: currentTask.value ? detail?.medianMs ?? null : model.medianMs,
    p90Ms: currentTask.value ? null : model.p90Ms,
    costPerAttemptUsd: currentTask.value ? null : model.costPerAttemptUsd,
    costPerSolvedUsd: currentTask.value ? null : model.costPerSolvedUsd,
  }
}

type VisibleModel = ReturnType<typeof modelResult>
const allRows = computed<VisibleModel[]>(() => {
  const labels = new Map<string, number>()
  for (const model of modelOptions.value) labels.set(model.label, (labels.get(model.label) ?? 0) + 1)
  return modelOptions.value
    .filter((row) => !selectedModel.value || row.id === selectedModel.value)
    .map((row) => ({ ...modelResult(row), visualLabel: (labels.get(row.label) ?? 0) > 1
      ? row.label + ' · ' + row.provider : row.label }))
})

function compareNumber(a: number | null, b: number | null, descending = false): number {
  if (a === null) return b === null ? 0 : 1
  if (b === null) return -1
  return descending ? b - a : a - b
}

const tableRows = computed(() => [...allRows.value].sort((a, b) => {
  if (a.ranked !== b.ranked) return a.ranked ? -1 : 1
  const quality = compareNumber(a.passRate, b.passRate, true)
  const speed = compareNumber(a.medianMs, b.medianMs)
  const cost = compareNumber(a.costPerAttemptUsd, b.costPerAttemptUsd)
  const name = a.visualLabel.localeCompare(b.visualLabel)
  if (selectedSort.value === 'quality') return quality || name
  if (selectedSort.value === 'speed') return speed || name
  if (selectedSort.value === 'cost') return cost || name
  return name
}))

const chartRows = computed(() => allRows.value.filter((row) => row.ranked))

const percentNumber = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 })
const secondsNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 1 })
const money = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD', maximumFractionDigits: 5 })
const int = new Intl.NumberFormat('en')

function percent(value: number | null): string {
  return value === null ? 'Not reported' : percentNumber.format(value)
}

function elapsed(value: number | null): string {
  if (value === null) return 'Not reported'
  if (value < 1000) return int.format(Math.round(value)) + ' ms'
  if (value < 60000) return secondsNumber.format(value / 1000) + ' s'
  const seconds = (value / 1000).toFixed(1)
  const minutes = Math.floor(Number(seconds) / 60)
  const remainder = Number((Number(seconds) % 60).toFixed(1))
  return minutes + 'm ' + remainder + 's'
}

function dollars(value: number | null): string {
  if (value === null) return 'Not reported'
  if (value > 0 && value < 0.00001) return '< $0.00001'
  return money.format(value)
}

function chartFor(key: 'passRate' | 'medianMs' | 'costPerAttemptUsd', format: (value: number | null) => string) {
  return [...chartRows.value]
    .sort((a, b) => compareNumber(a[key], b[key], key === 'passRate') || a.visualLabel.localeCompare(b.visualLabel))
    .map((row) => ({
      id: row.id,
      label: row.label + ' · ' + row.provider,
      visualLabel: row.visualLabel,
      value: row[key],
      formatted: format(row[key]),
    }))
}

const successChart = computed(() => chartFor('passRate', percent))
const timeChart = computed(() => chartFor('medianMs', elapsed))
const priceChart = computed(() => chartFor('costPerAttemptUsd', dollars))
const hasListEstimates = computed(() => chartRows.value.some((row) =>
  row.costPerAttemptUsd !== null && (row.pricingBasis === 'uncached-list' || row.pricingBasis === 'mixed')))
const timeMax = computed(() => chartRows.value.reduce((max, row) => Math.max(max, row.medianMs ?? 0), 1))
const priceMax = computed(() => chartRows.value.reduce((max, row) => Math.max(max, row.costPerAttemptUsd ?? 0), 0.00001))
const noRanked = computed(() => !chartRows.value.length ? 'No comparable models in this view.' : 'No values were reported.')

function taskScore(model: ModelResult, taskId: string): string {
  const row = model.byTask.find((entry) => entry.taskId === taskId)
  return row && row.attempts > 0 ? row.passed + ' / ' + row.attempts : 'Not run'
}

function taskClass(model: ModelResult, taskId: string): string {
  const row = model.byTask.find((entry) => entry.taskId === taskId)
  if (!row || row.attempts === 0) return 'score--missing'
  if (row.passed === row.attempts) return 'score--pass'
  if (row.passed === 0) return 'score--fail'
  return 'score--partial'
}
</script>

<template>
  <a class="skip-link" href="#main">Skip to results</a>
  <div class="dashboard">
    <header class="topbar">
      <div class="container topbar-inner">
        <a class="brand" href="./" aria-label="FreeHand Bench home">
          <span class="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" width="22" height="22">
              <path d="M4 19.5H20M6.5 16.5V10M12 16.5V5M17.5 16.5V8" stroke="currentColor"
                stroke-width="2" stroke-linecap="round"/>
            </svg>
          </span>
          FreeHand <span>Bench</span>
        </a>
        <div class="top-actions">
          <button v-if="hasResults" class="import-button" type="button" @click="importControl?.click()">
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
              <path d="M9 11V3m-3 3 3-3 3 3m2.5 5.5v3h-11v-3" stroke="currentColor" stroke-width="1.4"
                stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            Import JSON
          </button>
          <input ref="importControl" type="file" accept=".json,application/json" hidden @change="importReport">
        </div>
      </div>
    </header>

    <main id="main" ref="main" class="container main" tabindex="-1">
      <div class="hero">
        <div class="hero-copy">
          <div class="hero-label">
            <span class="radar-dot" aria-hidden="true"></span>
            Model evaluation
          </div>
          <h1>Coding benchmark</h1>
          <p>See which models finish the job, how long they take, and what each attempt costs.</p>
        </div>
        <dl v-if="hasResults" class="totals" aria-label="Benchmark totals">
          <div><dt>Models</dt><dd>{{ int.format(modelOptions.length) }}</dd></div>
          <div><dt>Tasks</dt><dd>{{ int.format(allTasks.length) }}</dd></div>
          <div><dt>Attempts</dt><dd>{{ int.format(attemptCount) }}</dd></div>
        </dl>
      </div>

      <p v-if="error" class="notice" role="alert">{{ error }}</p>
      <section v-if="!hasResults" class="empty-state" aria-labelledby="empty-title">
        <span class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="21" height="21" fill="none">
            <path d="M8 3.75h6.25L18 7.5v12.75H6V3.75h2Zm6 0V8h4M9 12h6m-6 4h6" stroke="currentColor"
              stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
        <div class="empty-copy">
          <h2 id="empty-title">{{ loading ? 'Looking for results' : 'No results yet' }}</h2>
          <p v-if="loading" role="status">Checking for leaderboard.json.</p>
          <p v-else-if="report">This report contains no verified model results. Import a report from a completed live run.</p>
          <p v-else>Import a leaderboard.json from a live run. The file stays in your browser.</p>
        </div>
        <button class="import-button import-button--primary" type="button" @click="importControl?.click()">
          <svg viewBox="0 0 18 18" width="16" height="16" fill="none" aria-hidden="true">
            <path d="M9 11V3m-3 3 3-3 3 3m2.5 5.5v3h-11v-3" stroke="currentColor" stroke-width="1.4"
              stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          Import JSON
        </button>
      </section>
      <template v-else-if="report">
        <div class="report-strip" role="status">
          <span class="mode-badge"><span aria-hidden="true"></span>Live results</span>
          <p><strong v-if="allTasks.length === 1">Smoke test · 1 task · </strong>{{ comparableCount }} comparable configurations<span v-if="excludedCount"> · {{ excludedCount }} excluded attempts</span> · {{ source }}</p>
          <span class="report-date">{{ report.suite.id }} v{{ report.suite.version }} · {{ dateStamp }} UTC</span>
        </div>
        <p v-if="!report.evaluationVersion" class="chart-note">Legacy scoring: some timeouts may include provider delays.</p>

        <section class="comparison" aria-labelledby="comparison-title">
          <div class="section-heading">
            <div>
              <p class="eyebrow">01 / Overview</p>
              <h2 id="comparison-title">{{ comparisonTitle }}</h2>
              <p class="section-note">{{ comparisonNote }}</p>
            </div>
            <div class="filters">
              <label>Model
                <select v-model="selectedModel">
                  <option value="">All models</option>
                  <option v-for="model in modelOptions" :key="model.id" :value="model.id">
                    {{ model.label }} · {{ model.provider }}
                  </option>
                </select>
              </label>
              <label>Task
                <select v-model="selectedTask">
                  <option value="">All tasks</option>
                  <option v-for="task in allTasks" :key="task.id" :value="task.id">{{ task.title }}</option>
                </select>
              </label>
            </div>
          </div>

          <div class="charts-grid" :class="{ 'charts-grid--task': currentTask }">
            <MetricChart id="pass-chart" heading="Success rate" subtitle="Higher is better" units="% passed"
                         tone="quality" :rows="successChart" :max="1" :empty-message="noRanked" />
            <MetricChart id="time-chart" heading="Median time" subtitle="Lower is better" units="Wall time"
                         tone="speed" :rows="timeChart" :max="timeMax" :empty-message="noRanked" />
            <MetricChart v-if="!currentTask" id="price-chart" heading="Cost per attempt" subtitle="Lower is better"
                         units="USD" tone="price" :rows="priceChart" :max="priceMax" :empty-message="noRanked" />
          </div>
          <p v-if="hasUnranked" class="chart-note">
            Only comparable configurations appear in live charts. Unranked results remain in the table.
          </p>
          <p v-else-if="currentTask" class="chart-note">Per-task pricing is not included in this export.</p>
          <p v-if="!currentTask && hasListEstimates" class="chart-note">
            List-rate estimates price every input token as uncached and may differ from billing.
          </p>
        </section>

        <section class="results" aria-labelledby="results-title">
          <div class="section-heading">
            <div>
              <p class="eyebrow">02 / Results</p>
              <h2 id="results-title">Model results</h2>
            </div>
            <label class="sort-label">Sort by
              <select v-model="selectedSort">
                <option value="quality">Success rate</option>
                <option value="speed">Median time</option>
                <option v-if="!currentTask" value="cost">Cost per attempt</option>
                <option value="name">Name</option>
              </select>
            </label>
          </div>

          <p v-if="tableRows.length && !currentTask" class="scroll-note">Scroll the table for more metrics.</p>
          <div v-if="tableRows.length" class="table-scroll model-table" role="region" tabindex="0" aria-label="Model results table">
            <table>
              <caption class="sr-only">{{ currentTask ? currentTask.title : 'All tasks' }} model results</caption>
              <thead>
                <tr>
                  <th scope="col">Model</th><th scope="col">Passed</th><th scope="col">Median</th>
                  <th v-if="!currentTask" scope="col">P90 time</th>
                  <th v-if="!currentTask" scope="col">$/attempt</th>
                  <th v-if="!currentTask" scope="col">$/solved</th>
                  <th v-if="!currentTask" scope="col">Usage coverage</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in tableRows" :key="row.id">
                  <th scope="row">
                    <span class="model-name">{{ row.label }}</span>
                    <span v-if="!row.ranked" class="tag">Unranked</span>
                    <span class="model-provider">{{ row.provider }}</span>
                  </th>
                  <td><strong>{{ percent(row.passRate) }}</strong><span class="secondary">{{ row.passed }} / {{ row.attempts }}</span><span v-if="!currentTask && row.excluded" class="secondary">{{ row.excluded }} excluded</span></td>
                  <td>{{ elapsed(row.medianMs) }}
                    <span v-if="!currentTask && row.timeoutCount" class="secondary">{{ row.timeoutCount }} agent {{ row.timeoutCount === 1 ? 'timeout' : 'timeouts' }}</span>
                    <span v-if="!currentTask && row.providerInterruptedCount" class="secondary">{{ row.providerInterruptedCount }} provider {{ row.providerInterruptedCount === 1 ? 'failure' : 'failures' }}</span>
                  </td>
                  <td v-if="!currentTask">{{ elapsed(row.p90Ms) }}</td>
                  <td v-if="!currentTask" :class="{ unknown: row.costPerAttemptUsd === null }">{{ dollars(row.costPerAttemptUsd) }}<span
                    v-if="row.costPerAttemptUsd !== null && (row.pricingBasis === 'uncached-list' || row.pricingBasis === 'mixed')"
                    class="secondary">{{ row.pricingBasis === 'mixed' ? 'Mixed basis' : 'Uncached list rate' }}</span></td>
                  <td v-if="!currentTask" :class="{ unknown: row.costPerSolvedUsd === null }">{{ dollars(row.costPerSolvedUsd) }}</td>
                  <td v-if="!currentTask">{{ percent(row.usageCoverage) }}<span v-if="row.pricingCoverage != null"
                      class="secondary">{{ percent(row.pricingCoverage) }} priced</span></td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="empty-panel">This report has no model results yet.</p>
        </section>

        <section v-if="taskRows.length && allRows.length" class="tasks" aria-labelledby="task-title">
          <div class="section-heading">
            <div>
              <p class="eyebrow">03 / Task detail</p>
              <h2 id="task-title">Passed attempts by task</h2>
            </div>
            <p class="section-note">Passed / attempted</p>
          </div>
          <div class="table-scroll task-table" role="region" tabindex="0" aria-label="Task detail table">
            <table>
              <caption class="sr-only">Passed attempts for each model and task</caption>
              <thead>
                <tr><th scope="col">Task</th>
                  <th v-for="row in tableRows" :key="row.id" scope="col">{{ row.visualLabel }}
                    <span v-if="!row.ranked" class="secondary">Unranked</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="task in taskRows" :key="task.id">
                  <th scope="row">
                    {{ task.title }}
                    <span class="model-provider">{{ task.category }}</span>
                  </th>
                  <td v-for="row in tableRows" :key="row.id">
                    <span class="task-score" :class="taskClass(row, task.id)">{{ taskScore(row, task.id) }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <footer class="method" aria-labelledby="method-title">
          <div>
            <h2 id="method-title">Run settings</h2>
            <p>Passes come from task verifiers, not the agent’s exit code. Time excludes grading. Prices are estimates in USD.</p>
          </div>
          <dl>
            <div><dt>Harness</dt><dd>{{ report.harness.revision.slice(0, 12) }}</dd></div>
            <div><dt>Repeats</dt><dd>{{ report.settings.repeats }}</dd></div>
            <div><dt>Timeout</dt><dd>{{ elapsed(report.settings.timeoutMs) }}</dd></div>
            <div v-if="report.settings.profile"><dt>Profile</dt><dd>{{ report.settings.profile }}</dd></div>
            <div><dt>Max turns</dt><dd>{{ report.settings.maxTurns }}</dd></div>
            <div><dt>Max requests</dt><dd>{{ report.settings.maxRequests }}</dd></div>
          </dl>
        </footer>
      </template>
    </main>
  </div>
</template>
