export type Mode = "mock" | "proxy-mock" | "live";
export type Target = { id: string; label: string; provider: string; model: string };
export type Profile = "standard" | "bash-only";
export type Settings = { profile?: Profile; repeats: number; timeoutMs: number; maxTurns: number; maxRequests: number; maxOutputTokens: number };
export type Task = {
  id: string; title: string; category: string; prompt: string; starter: string; solution: string;
  checks: { input: unknown; output: unknown }[];
};
export type Usage = { input: number; cachedInput: number | null; cacheWrite: number | null; output: number };
export type Rate = {
  provider: string; model: string; effectiveAt: string; source: string;
  cachePolicy?: "reported" | "uncached-list";
  inputPerMTok: number; cachedInputPerMTok?: number; cacheWritePerMTok?: number; outputPerMTok: number;
};
export type RequestPhase = "pending-headers" | "streaming" | "complete" | "http-error" | "stream-error"
  | "transport-error" | "protocol-error" | "route-error" | "invalid-request";
export type RequestObservation = {
  phase?: RequestPhase; headersMs?: number | null;
  status: number | null; route: string | null; fallbackAttempts: number | null; verified: boolean;
  elapsedMs: number; firstOutputMs: number | null; usage: Usage | null;
  usageSource: "provider" | "proxy-estimate" | "missing"; streamError: boolean;
};
export type Verdict = "pass" | "fail" | "timeout" | "agent-error" | "unverified" | "infra-error";
export type Attribution = "verified-output" | "workspace-checks" | "upstream-headers" | "upstream-stream"
  | "upstream-http" | "route" | "agent-budget" | "agent-timeout" | "agent-exit" | "verifier-unavailable";
export type Attempt = {
  evaluationVersion?: 2; attribution?: Attribution; upstreamElapsedMs?: number; agentStatus?: string | null;
  schemaVersion: 1; mode: Mode; transport?: "kilo-free" | "freellmapi" | "local-mock"; suiteVersion: string; harnessRevision: string; target: Target;
  taskId: string; repeat: number; startedAt: string; durationMs: number; verifierMs: number | null;
  verdict: Verdict; ranked: boolean; checksPassed: number; checksTotal: number; exitCode: number | null;
  requests: RequestObservation[]; usage: Usage | null; estimatedCostUsd: number | null;
  pricing: { source: string; effectiveAt: string; basis: "reported" | "uncached-list" } | null;
};
