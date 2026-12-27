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
