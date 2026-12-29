# Episode authoring architecture benchmark

This opt-in regression measures the same nine-Clip authoring operation through four existing interfaces. It uses an isolated SQLite fixture, a real loopback HTTP Backend, a real MCP session and independent installed CLI processes. Every edit is explicitly edit-only. No media generation, provider calls, model inference or production data are used.

## Reproduce

Build the Canvas Agent, then run the scoped Backend test with `CANVAS_EPISODE_BENCHMARK=1`:

```sh
pnpm --filter @basketikun/canvas-agent run build
CANVAS_EPISODE_BENCHMARK=1 pnpm --filter @helishou/infinite-canvas-backend exec node --import tsx --test --test-name-pattern='episode checkout and nine' src/drama/production-canvas.test.ts
```

Read the single `EPISODE_BENCHMARK` JSON line.

- A: existing per-Clip MCP workbench read (context + runtime) and edit, repeated nine times.
- B: the same operations via the corresponding Backend HTTP routes.
- C: one MCP episode checkout and one atomic edit with nine Clip-scoped authoring baselines.
- D: installed CLI checkout and apply, including two process starts and local prompt file writes. The workspace retains context; terminal output does not repeat it.

All four paths run after the core checkout/rollback test on one small fixture. Each applies nine distinct prompts; subsequent paths start from the previously edited fixture, with similarly sized prompt strings. Network calls are counted at the business HTTP boundary; MCP transport handshake and observability traffic are excluded. Backend serialized response bytes are counted before HTTP compression. Tool output bytes are serialized returned JSON, excluding protocol envelope and uncounted local file content. Timing uses one warm local run and is illustrative, not an acceptance threshold.

## First observed cloud fixture run (2026-12-29)

| Path | Backend calls | Backend response bytes | Tool result bytes | Elapsed |
| --- | ---: | ---: | ---: | ---: |
| A: fine-grained MCP | 18 | 67,452 | 35,668 | 461 ms |
| B: fine-grained HTTP | 18 | 67,369 | 67,369 | 347 ms |
| C: batch MCP | 2 | 14,389 | 10,855 | 80 ms |
| D: batch CLI | 2 | 14,389 | 1,201 | 717 ms |

C reduces business round trips by 88.9%, Backend response bytes by 78.7%, and returned JSON bytes by 69.6% against A. C's measured elapsed time improved 82.6% in this particular run. D has smaller terminal output, but two cold CLI process launches and filesystem work make this tiny case slower than C. Workspace files still contain context; terminal output size is not a measurement of model tokens.

The evidence supports retaining MCP and consolidating business operations before replacing the transport. It does not establish real-project token savings, end-to-end production latency or semantic video quality. The user-supplied episode-six production sample and repeated cold/warm benchmarks remain separate acceptance work.

The default regression also verifies nine atomic writes, an all-or-nothing rollback when the last Clip has a true conflict, no conflict on an unrelated viewport edit, idempotent replay, revision-bound chunk reads, and no media tasks or reopening of completed production.
