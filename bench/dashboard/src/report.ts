export interface Task {
  id: string
  title: string
  category: string
}

export interface TaskResult {
  taskId: string
  passed: number
  attempts: number
  medianMs: number | null
}

export interface ModelResult {
  id: string
  label: string
  provider: string
  model: string
  ranked: boolean
  passed: number
  attempts: number
  excluded?: number
  timeoutCount?: number
  providerInterruptedCount?: number
  upstreamMedianMs?: number | null
  passRate: number | null
  medianMs: number | null
  p90Ms: number | null
  costPerAttemptUsd: number | null
  costPerSolvedUsd: number | null
  usageCoverage: number
  pricingCoverage?: number | null
  pricingBasis?: "reported" | "uncached-list" | "mixed" | null
  byTask: TaskResult[]
}

export interface Report {
  schemaVersion: 1
  evaluationVersion?: number
  mode: 'live'
  kind?: 'live'
  suite: { id: string; version: string; tasks: Task[] }
  generatedAt: string
  harness: { revision: string }
  settings: { profile?: "standard" | "bash-only"; repeats: number; timeoutMs: number; maxTurns: number; maxRequests: number }
  models: ModelResult[]
}

type RecordData = Record<string, unknown>

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function record(value: unknown): value is RecordData {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function count(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value)
}

function rate(value: unknown): value is number {
  return finite(value) && value <= 1
}

/** Validate only the versioned public contract; allow additive exporter fields. */
export function parseReport(value: unknown): Report {
  requireValue(record(value) && value.schemaVersion === 1, 'Expected a schema version 1 leaderboard.')
  requireValue(value.evaluationVersion === undefined || value.evaluationVersion === 2, 'Unsupported scoring version.')
  requireValue(value.mode === 'live' && (value.kind === undefined || value.kind === 'live'),
    'Only live benchmark reports are accepted.')
  requireValue(nonblank(value.generatedAt) && Number.isFinite(Date.parse(value.generatedAt)), 'The report date is invalid.')
  requireValue(record(value.harness) && nonblank(value.harness.revision), 'The harness revision is missing.')
  requireValue(record(value.suite) && nonblank(value.suite.id) && nonblank(value.suite.version)
    && Array.isArray(value.suite.tasks), 'The task suite is invalid.')
  const taskIds = new Set<string>()
  for (const task of value.suite.tasks) {
    requireValue(record(task) && nonblank(task.id) && nonblank(task.title)
      && nonblank(task.category) && !taskIds.has(task.id), 'The task suite has an invalid or duplicate task.')
    taskIds.add(task.id)
  }

  const settings = value.settings
  requireValue(record(settings) && ['repeats', 'timeoutMs', 'maxTurns', 'maxRequests'].every((key) => {
    const measure = settings[key]
    return count(measure) && measure > 0
  }), 'The benchmark settings are invalid.')

  requireValue(Array.isArray(value.models), 'The report has no models array.')
  const modelIds = new Set<string>()
  for (const model of value.models) {
    requireValue(record(model) && nonblank(model.id) && !modelIds.has(model.id)
      && nonblank(model.label) && nonblank(model.provider) && nonblank(model.model)
      && typeof model.ranked === 'boolean', 'The report has an invalid or duplicate model.')
    modelIds.add(model.id)
    requireValue(count(model.attempts) && count(model.passed) && model.passed <= model.attempts
      && (model.passRate === null || rate(model.passRate)) && rate(model.usageCoverage), 'Model scores are invalid.')
    requireValue([model.excluded, model.timeoutCount, model.providerInterruptedCount].every(x => x === undefined || count(x)),
      'The excluded attempt count or diagnostic counts are invalid.')
    requireValue(model.upstreamMedianMs == null || finite(model.upstreamMedianMs), 'Upstream time is invalid.')
    for (const key of ['medianMs', 'p90Ms', 'costPerAttemptUsd', 'costPerSolvedUsd']) {
      requireValue(model[key] === null || finite(model[key]), 'Model timing or price values are invalid.')
    }
    requireValue(model.pricingCoverage === undefined || model.pricingCoverage === null || rate(model.pricingCoverage),
      'Pricing coverage is invalid.')
    requireValue(model.pricingBasis == null || model.pricingBasis === "reported"
      || model.pricingBasis === "uncached-list" || model.pricingBasis === "mixed", 'Pricing basis is invalid.')
    requireValue(Array.isArray(model.byTask), 'The report has no per-task scores.')
    const modelTasks = new Set<string>()
    for (const row of model.byTask) {
      requireValue(record(row) && typeof row.taskId === 'string' && taskIds.has(row.taskId)
        && !modelTasks.has(row.taskId) && count(row.attempts) && count(row.passed)
        && row.passed <= row.attempts && (row.medianMs === null || finite(row.medianMs)), 'A per-task score is invalid.')
      modelTasks.add(row.taskId)
    }
  }
  return value as unknown as Report
}
