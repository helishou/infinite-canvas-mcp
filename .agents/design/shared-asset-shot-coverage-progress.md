# Shared assets and shot coverage — implementation progress

First batch (308b5fa):
- Read-only drama coverage endpoint; exact shared catalogue; incremental repairs for missing cards and registered entities.
- Explicit canonical shared library registration then per-episode adoption, without rewriting legacy independently owned plans.
- Shared image generation uses singleflight for identical source identity within the process; no silent image-stage success.
- Prop IDs, explicit voice-only usage and scene membership preserved.

Second batch:
- Modern fresh automatic episodes extract characters, scenes and props from episode script and original chapter text before storyboard generation. The catalogue exposes typed IDs, aliases and descriptions. Model must return reuse/new/ambiguous with evidence, and reuse must specify an exact, verified ID. Invalid/unresolved decisions do not write or auto-retry; successful identical extraction receipts are reused. This is incremental episode extraction against a drama-wide catalogue, not a complete upfront all-episode manuscript scan.
- Reuse carries source and identity revision preconditions through the existing episode adoption transaction. New registrations serialize in-process per drama; same-name/alias collisions stop instead of creating another identity. No legacy data migration. Cross-process duplicate-new detection still requires a durable registration protocol.
- Exact scene ID wins over redundant display labels; explicit offscreen-only usage is informational and does not require an image. Later visible usage of the same entity does require its image.
- Fresh automatic storyboard Clip planning uses contiguous duration-safe partitioning with an eight-ordinary-image budget to reserve one possible H3 tail-frame slot. No Shot frame count or dialogue changes; impossible splits fail. The final derived picture list is never truncated. Actual Picture multiplicity (outfits, chosen anchors, etc.) and saved explicit overrides are checked before writer calls, and H3's existing compilation/engine preflight checks actual submitted media. A smaller model-specific budget is not yet used to plan splits.
- Shared media query resolves exact identities including verified aliases and returns explicit empty when unavailable. Automated prompting must not fall through to a stale local image. This read path uses original saved production, without mutation.
- Existing saved prompts, manual exclusions, archives and selected takes remain preserved.

Remaining:
- Complete whole-drama source scan with bounded incremental receipts, migration of old local plans into proven shared sources, and ambiguity recovery UI.
- Persisted cross-restart shared image/submission claims, repair queues, lower model-specific budgets and accurate actual-submission/formal reference comparison across all manual and MCP paths.
- P1 actual-duration composition/dialogue quality inspection and real four-episode verification on production data. No actual GPU calls, production DB migrations or deployment performed.

Third batch:
- Whole-drama plan job for a fresh, unscoped modern run scans the persisted chapter bodies in bounded, Unicode-safe batches before episode script jobs. Batch identity is content-derived, decisions and registered canonical IDs persist separately; scans never adopt into an arbitrary episode. Scoped starts do not scan the entire drama. Existing completed plan jobs are not reset. A detected conflict stops rather than merging by name. A missing or changed original text-task receipt must be reviewed, not replayed as a new paid request.
- Automatic first shared image uses a durable SQLite intent keyed by exact canonical drama/asset/project/node. Only the initial reservation winner may submit; later calls observe the original task. A readable selected image wins over an old intent, including after pruning. A missing receipt waits briefly then becomes explicit review; a terminal failure requires an explicit manual regenerate. Manual regenerate remains a distinct new action. This intentionally does not automatically retry an unverified request.
- The fanout parent resumes the shared-only asset executor (or scan executor) rather than claiming that one child proves all work complete. Waiting first-image receipts do not consume scheduler attempts, and cast rows retain the original task ID where available.
- Tested on isolated temporary databases with simulated engine results and lost response/reopen paths. No production data migration or real model execution.

Remaining work: audit existing completed/legacy dramas before any migration, exact registration across processes and durable local/nonshared image recovery, actual model-specific split caps, full production media/voice acceptance, and actual four-episode verification. The new shared-image intent table is created additively by existing pipeline DDL on next backend startup; no existing row is rewritten.

Fourth batch:
- Modern local-only first-image path goes through the existing regeneration API with an explicit ensureLocalOnly mode. A new additive durable intent is keyed by drama, episode, asset, project and entity node; it retains the exact task ID and authoring fingerprint before submission. Already archived selected local media is verified/reused, and old active or terminal tasks without a proven selected image are parked/reported rather than automatically replaced. Generator-created result nodes are matched only through the exact task/source/project identity. Recovering one local image keeps the other outfit slots, and the guarded bind runs inside the existing SQLite transaction. It does not change frozen published snapshots.
- Read-only GET /drama/projects/:dramaId/production/asset-migration-audit locates local plans, explicit shared-source proof, local archived-media validity, candidates by display name (review only), consumers, pinned pictures and frozen/active blockers. The audit never performs an adoption, changes an ID or modifies an existing project. It does not claim that an exact-source candidate is safe to migrate without a separate reviewed apply plan.
- Tested HTTP/SQLite fixture reads, image task loss/reopen, exact generated result identity, old active/terminal task exclusion, stale authoring and frozen migrations. No actual production DB access, migration or generation.

Remaining: controlled migration rehearsal for independent assets and shared source candidates; durable cross-process registration and complete model-capacity-based splitting; P1 actual duration, audio and dialogue acceptance. Existing historical jobs without recoverable receipts still require explicit review rather than a guessed new submission.
