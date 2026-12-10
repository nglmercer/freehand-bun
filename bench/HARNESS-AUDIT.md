# FreeHand harness and benchmark audit

Reference: [Microsoft's article](https://microsoft.github.io/FreeHand/) and
[source at 1abb49f](https://github.com/microsoft/FreeHand/tree/1abb49f5f7d4bf69e62a0f84397bcd0434687c2e).
This is a comparison of mechanics and measurement, not a reproduction of
Microsoft's scores. The published tasks, model tiers, and budgets differ.
Microsoft reports that its simpler harness helped the frontier models in its
study, while the first-party harnesses did better on the lower-tier models.
Its Harbor integration also pins transport differently from our SSE runs.

## Findings and fixes

1. **A later provider stall looked like the model ran out of time.** The original
   live smoke reached the deadline waiting for the next response from Muse Ember:
   its first verified call took 68.6 s; the second had no recorded response headers before
   cancellation. It was counted as a ranked model timeout and the pending request
   was recorded as 0 ms. The Nano/Ultra probes showed the same last-call pattern.
   This does not establish provider root cause (queue, network, inference, or
   failure to respond), and it does not say whether the workspace was correct.
   Capture request phase and observed elapsed time before cancellation. Report
   upstream stalls, stream failures and HTTP failures separately; exclude those
   attempts from model scores. Preserve the original logs.
2. **The verifier was skipped on deadlines.** It now checks the final workspace
   after the isolated agent process ends, even on a deadline. When the route and
   transport were healthy, correct output counts even if the final explanation
   was not delivered. For infrastructure interruptions we still record how much
   passed, but do not rank the attempt. CLI cases verify the fixed adapter is
   unchanged. A verifier startup failure is infrastructure, not bad code.
3. **The chat stream could wait after completion or accept a broken stream.**
   A complete Chat stream does not need the connection to close after `[DONE]`.
   The parser now exits at that marker, rejects a missing finish reason and
   propagates embedded errors. Keepalive comments no longer reset the idle timer.
4. **We had no apples-to-apples harness comparison.** The standard runner
   exposes terminal, file editing, task tracking and a finish tool. The
   opt-in `bash-only` profile uses one shell tool, a shorter prompt, editable
   context, and natural completion. It reuses the same Bun agent loop and
   verifier; it is not Microsoft's runtime. The profile is recorded in reports.
   Do not assume this profile is better for small or free models.

## How to get a defensible comparison

- First compare **the same exact model and serving provider** under both
  profiles, with the same task set, transport, timeout, and token/turn budgets.
  Alternate order and use at least three attempts per task where quotas permit.
  Then compare different models under one fixed profile. Don't change both
  variables in the same comparison.
- Report total wall time, upstream wait/stream time, coverage and distinct
  failure reasons. A one-task smoke confirms connectivity, tool use and grading,
  not general ability. The v2 exports include `evaluationVersion: 2` and a
  per-attempt `attribution`; older imports are labeled legacy.
- After basic JS fixtures, add pinned repository tasks with dependency caches,
  real test suites in the isolated verifier, and known-good control patches.
  The current fixtures only grade their stated behavioral contract; they do
  not test repository-scale work, context compression quality, or complex
  build orchestration.
- Keep mock traffic in validation only; only real qualified reports belong on
  the public comparison. Do not widen the sandbox or give the agent credentials
  just to copy the reference implementation.
