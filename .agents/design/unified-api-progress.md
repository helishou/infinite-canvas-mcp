# Unified API migration — pipeline slice

Baseline: dot/canvas-next 4c92c3b. The shared source for this slice is
`@basketikun/canvas-agent/drama/pipeline-api`. HTTP URLs and the existing
DramaPipeline service remain stable; no database or runtime migration.

| Capability | HTTP suffix / path | Web | MCP / compatibility |
| --- | --- | --- | --- |
| Read pipeline status | /pipeline/status, legacy /pipeline?history=1 | fetchDramaPipelineStatus, fetchDramaPipelineHistory, fetchDramaEpisodeRunProgress | drama_pipeline_status with projection |
| Start | /pipeline/start | startDramaPipeline | control.start (episodes/options) |
| Runtime options | /pipeline/options | updateDramaPipelineOptions | control.options; HTTP accepts old flat body |
| Pause | /pipeline/pause | pauseDramaPipeline | control.pause |
| Resume | /pipeline/resume | resumeDramaPipeline | control.resume(scope), missing scope defaults current |
| Review | /pipeline/approve | approveDramaPipelineEpisode | control.approve requires current kind/fingerprint/operationId; missing legacy fields rejected before dispatch |
| Revoke | /pipeline/revoke | existing HTTP capability | control.revoke |
| Release | /pipeline/release | releaseDramaPipelineMedia | control.release |
| Retry failures | /pipeline/retry-failed | retryFailedDramaPipeline | control.retry_failed |
| Retry job | /pipeline/retry-job | retryDramaPipelineJob | control.retry_job requires retryVersion |
| Stop job | /pipeline/cancel-job | cancelDramaPipelineJob | control.cancel_job; segment requires exact stopVersion |
| Generate selected / whole episode | /pipeline/segments/generate | generateDramaPipelineSegments, generateDramaPipelineEpisode | control.generate_segments / generate_episode |
| Rewrite prompts | /drama/pipeline/prompts/rewrite | existing HTTP capability | control.rewrite_prompts (episode owner verified) |
| Rescript | /drama/pipeline/script/rewrite | rewriteDramaEpisodeScript | drama_rescript_episode, including options and expected drama owner |
| Script candidate read/review | /drama/episodes/:episodeId/script-proposal-review/:jobId | fetchDramaScriptProposalReview, resolveDramaScriptProposalReview | drama_get_script_review / drama_resolve_script_review |

MCP registration uses the actual enabled static declarations plus the
dynamic plugin registry snapshot for the schema fingerprint. Production
profile includes pipeline controls and exact script review. Diagnostics
has read capability only for these Studio operations. Original MCP names
are retained. Legacy HTTP approval remains subject to the existing
authoritative versioned review gate.

Remaining migrations:
- Canvas edit transport: Web /ops and canvas_apply_commands already share
  the DB transaction. canvas_apply_ops also prepares frozen MCP receipts
  and may initiate generation; preserve these distinct semantics and
  existing receipt fingerprints instead of redirecting it blindly.
- Production source edits and shared asset identity: use the existing
  production contract and authority resolver, including projection outbox.
- Asset and media workflows, reference slots, output selection, composition,
  project/resource/diagnostics tools: inventory and migrate by domain.
- Status/readiness response DTOs and large candidate text projections:
  complete shared output typing, precise paging, and coverage of all
  consumers. No claim of repository-wide convergence or production rollout.

Verification: the shared route-to-MCP mapping test enumerates every
registered pipeline write route; real HTTP/SQLite/MCP tests exercise
versioned approval, retry, cancel, script candidate read/decision and
paused-scope behavior. The browser review fixture verifies actual UI clicks.

## M2 — canvas collaboration, production owner and reference catalog

M1 is published as 2001893 on dot/canvas-next. The next slice shares the
browser-safe collaboration API, including command envelope, exact revision
fields, full/delta response and receipt paths. Browser text/outbox and
candidate clients, Agent and MCP use the same paths. The DB transaction,
frozen MCP receipt payload, canonical fingerprint and old write route are
unchanged. MCP smart-node restrictions remain separate from the browser
operation envelope; old canvas_apply_ops generation orchestration is retained.

Production owner paths and edit/publish/restore/preflight/receipt suffixes
now come from one module for Web, MCP, workspace and Backend. Restore
validation and publish schema are shared. The new read-only
production_get_operation_receipt uses the actual production receipt, not
the unrelated generic MCP command receipt; it returns a compact historical
projection without submitting any work.

Project-level project reference asset reads and writes now run through the
same CanvasReferenceService in Backend. MCP no longer merges a stale
whole asset on its side or changes tags/subject identity from an omitted
field. Analysis name-echo checks apply at the service boundary; repeat
analysis uses the existing timestamp when the content is unchanged.
This is the Clip reference catalog, distinct from the drama shared asset
identity resolver and global asset library. No schema/data migration,
service restart or model call is needed in this slice.

Global asset catalog route/scope contracts now cover Web and MCP; paged
MCP reads support character/scene/prop, folder and drama filters. Frozen
asset batch receipts remain separate from single-asset writes. Cross-drama
asset import shares the exact replacement-proof schema with Web, HTTP and
MCP; MCP defaults to preview-only and cannot bypass stable identity checks.

Remaining: global asset write/patch receipt unification, layout/subject
authoring route inventory, generation and engine
control (M3), remaining tool/skill discovery (M4) and integrated rollout (M5).
