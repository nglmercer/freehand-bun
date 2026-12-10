import type { Attempt, Rate, Settings, Task, Target, Usage } from "./contracts";

export function estimateCost(usage: Usage, rate: Rate): number | null {
  if (rate.inputPerMTok === 0 && rate.outputPerMTok === 0
    && rate.cachedInputPerMTok === 0 && rate.cacheWritePerMTok === 0) return 0;
  if (rate.cachePolicy === "uncached-list") {
    return (usage.input * rate.inputPerMTok + usage.output * rate.outputPerMTok) / 1_000_000;
  }
  if (usage.cachedInput === null || usage.cacheWrite === null) return null;
  if (usage.cachedInput + usage.cacheWrite > usage.input) return null;
  if (usage.cachedInput > 0 && rate.cachedInputPerMTok === undefined) return null;
  if (usage.cacheWrite > 0 && rate.cacheWritePerMTok === undefined) return null;
  return ((usage.input - usage.cachedInput - usage.cacheWrite) * rate.inputPerMTok
    + usage.cachedInput * (rate.cachedInputPerMTok ?? 0)
    + usage.cacheWrite * (rate.cacheWritePerMTok ?? 0)
    + usage.output * rate.outputPerMTok) / 1_000_000;
}

export function percentile(nums: number[], p: number): number | null {
  if (nums.length === 0) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const i = (sorted.length - 1) * p;
  return Math.round(sorted[Math.floor(i)] + (sorted[Math.ceil(i)] - sorted[Math.floor(i)]) * (i % 1));
}

function summarize(target: Target, tasks: Task[], rows: Attempt[], repeats: number) {
  const accepted = rows.filter(x => x.ranked);
  const passed = accepted.filter(x => x.verdict === "pass").length;
  const withCost = accepted.filter(x => x.estimatedCostUsd !== null);
  // Do not compare costs across unequal/missing subsets.
  const sum = accepted.length && withCost.length === accepted.length
    ? withCost.reduce((sum, x) => sum + x.estimatedCostUsd!, 0) : null;
  const coverage = new Set(accepted.map(a => a.taskId + ":" + a.repeat));
  const ranked = tasks.length > 0 && accepted.length === rows.length
    && coverage.size === tasks.length * repeats
    && tasks.every(t => Array.from({length:repeats},(_,i) => coverage.has(t.id + ":" + (i+1))).every(Boolean));
  return {
    ...target, ranked, passed, attempts: accepted.length, excluded: rows.length - accepted.length,
    passRate: accepted.length ? passed / accepted.length : null,
    medianMs: percentile(accepted.map(x => x.durationMs), 0.5),
    p90Ms: percentile(accepted.map(x => x.durationMs), 0.9),
    firstOutputMedianMs: percentile(accepted.flatMap(x => x.requests.flatMap(req =>
      req.firstOutputMs === null ? [] : [req.firstOutputMs])), 0.5),
    costPerAttemptUsd: sum === null ? null : sum / accepted.length,
    costPerSolvedUsd: sum === null || passed === 0 ? null : sum / passed,
    usageCoverage: accepted.length ? accepted.filter(x => x.usage !== null).length / accepted.length : 0,
    pricingCoverage: accepted.length ? withCost.length / accepted.length : 0,
    pricingBasis: withCost.length && withCost.every(x => x.pricing?.basis === "uncached-list")
      ? "uncached-list" : withCost.some(x => x.pricing?.basis === "uncached-list") ? "mixed"
      : withCost.length ? "reported" : null,
    timeoutCount: rows.filter(x => x.verdict === "timeout").length,
    providerInterruptedCount: rows.filter(x => x.attribution === "upstream-headers"
      || x.attribution === "upstream-stream" || x.attribution === "upstream-http").length,
    upstreamMedianMs: percentile(rows.filter(x => x.upstreamElapsedMs !== undefined).map(x => x.upstreamElapsedMs!),0.5),
    errorCount: rows.filter(x => x.verdict === "agent-error" || x.verdict === "infra-error").length,
    byTask: tasks.map(({ id: taskId }) => {
      const items = accepted.filter(x => x.taskId === taskId);
      return { taskId, passed: items.filter(x => x.verdict === "pass").length,
        attempts: items.length, medianMs: percentile(items.map(x => x.durationMs), 0.5) };
    }),
  };
}

export function leaderboard(params: {
  kind: Attempt["mode"]; rows: Attempt[]; tasks: Task[]; targets: Target[]; settings: Settings;
  revision: string; suiteId: string; suiteVersion: string; taskDigest: string;
}) {
  const p = params;
  const models = p.targets.map(t => summarize(t, p.tasks, p.rows.filter(x => x.target.id === t.id),p.settings.repeats))
    .sort((a, b) => Number(b.ranked) - Number(a.ranked) || (b.passRate ?? -1) - (a.passRate ?? -1)
      || (a.medianMs ?? Infinity) - (b.medianMs ?? Infinity) || a.id.localeCompare(b.id));
  return {
    schemaVersion: 1 as const,
    evaluationVersion: p.rows.length && p.rows.every(x => x.evaluationVersion === 2) ? 2 : undefined,
    mode: p.kind === "live" ? "live" : "mock", kind: p.kind,
    generatedAt: new Date().toISOString(),
    harness: { revision: p.revision },
    suite: { id: p.suiteId, version: p.suiteVersion, sha256: p.taskDigest,
      tasks: p.tasks.map(({ id, title, category }) => ({ id, title, category })) },
    settings: p.settings, models,
  };
}
