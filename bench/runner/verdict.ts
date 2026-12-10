import type { Attribution, RequestObservation, Verdict } from "./contracts";

export function scoreAttempt(input: {
  requests: RequestObservation[]; timedOut: boolean; budgetExceeded: boolean;
  exitCode: number | null; agentStatus: string | null; checksPassed: number | null; checksTotal: number;
}): { verdict: Verdict; attribution: Attribution; ranked: boolean } {
  const q = input.requests;
  const verdict = (verdict: Verdict, attribution: Attribution) => ({
    verdict, attribution, ranked: verdict !== "infra-error" && verdict !== "unverified",
  });
  if (q.some(x => x.phase === "route-error" || (x.fallbackAttempts ?? 0) > 0))
    return verdict("unverified","route");
  // Classify supply/transport failures separately, even after a good earlier turn.
  if (q.some(x => x.phase === "pending-headers" || x.phase === "transport-error"))
    return verdict("infra-error","upstream-headers");
  if (q.some(x => x.phase === "streaming" || x.phase === "stream-error" || x.phase === "protocol-error" || x.streamError))
    return verdict("infra-error","upstream-stream");
  if (q.some(x => x.phase === "http-error"))
    return verdict("infra-error","upstream-http");
  if (!q.some(x => x.verified && x.phase === "complete"))
    return verdict("infra-error","verifier-unavailable");
  if (q.some(x => x.phase === "invalid-request" || !x.verified))
    return verdict("agent-error","agent-exit");
  if (input.checksPassed === null) return verdict("infra-error","verifier-unavailable");
  // Score the delivered workspace, not a final chat message or exit code.
  if (input.checksPassed === input.checksTotal) return verdict("pass","verified-output");
  if (input.timedOut) return verdict("timeout","agent-timeout");
  if (input.budgetExceeded || input.agentStatus?.startsWith("stopped_max_"))
    return verdict("fail","agent-budget");
  if (input.exitCode !== 0 || input.agentStatus === "error")
    return verdict("agent-error","agent-exit");
  return verdict("fail","workspace-checks");
}
