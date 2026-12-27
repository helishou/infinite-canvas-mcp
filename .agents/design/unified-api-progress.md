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
