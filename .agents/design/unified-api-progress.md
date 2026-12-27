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

## M3 — generation and task lifecycle slice

M2 is published as c7329a0. Browser and MCP now use the same exact selected
Clip batch endpoint and receipt model, including per-target scheduled,
reused, blocked and unconfirmed outcomes. The generic MCP batch requires a
stable request key. Selection pairs are validated before dispatch; a
duplicate pair or non-H3 generation request cannot start a batch.
Task query paths, confirmation schema and stop-binding payload are shared.
A pending first-pass confirmation is a real task status. MCP exact-ID
reads bypass canvas selection, retrieve the persisted receipt without
live preview, and preserve the whole explicitly requested ID list.
MCP can retry or reclaim through the existing task lifecycle routes.
The old ComfyUI cancellation tool now targets the existing Backend task
ID through the canonical stop service, never guessing an engine task ID.
Task history tombstones return 410, not a fake 404.
Clip-scoped MCP cancellation checks exact scope and observed binding again
at Backend stop time; no child-to-parent implicit escalation.

External gateway lifecycle remains owned by Media2API (ComfyUI/Tela);
no changes to remote-engine provider internals, production data, or
active tasks in this slice. Subsequent work must finish the remaining
model/workflow catalog and execution-channel DTOs, global asset write
receipts, plugin/skill compatibility inventory and deployment checks.

Exact batch caller hashes now include the ordered node/Clip pairs: the saved
receipt survives an edited or deleted canvas and cannot be replayed against
a different selection. Studio generates a unique request ID before submit;
network errors identify that original ID instead of recommending a replay.
MCP preserves structured per-Clip HTTP 400 failures, including recovery IDs.

Muse2API image alias is an explicit direct image route, not a Media2API
workflow. Reference-image requests use its documented JSON generations
endpoint in original order, with exact channel affinity and no speculative
fallback POST. Same-origin authenticated result imports do not leak the
channel token to other origins.

## M4 — asset write receipts and model option identity

M3 published as 18c1a42. Ordinary and shared library single-item writes
now record the same stable operation ID atomically with the actual write.
An exact replay is checked before deciding the current source/owner; older
operation replay does not undo a later relocation, revive a deleted asset,
or publish a second write event. The receipt endpoint is read-only,
distinguishes historical commitment from current existence/ownership, and
does not expose unrelated image-adoption receipts. Existing shared receipt
hashes and frozen batch receipt namespaces remain compatible.
MCP assets_patch uses the Web PATCH handler with the shared context and
partial-field schema, and assets_get_write_receipt reads the same receipt.
The returned asset view reflects the current state, not a historical
snapshot. Legacy full-library synchronisation without operationId remains
compatible; it is not a versioned external write.

Configured model discovery now shares stable channel IDs, duplicate
deduplication, and hidden-model visibility with Web selectors. Bare
ambiguous model names return explicit channel candidates instead of
arbitrarily describing the first provider. Exact historical IDs may still
be inspected. This is configuration discovery, not a live provider health
check or a complete workflow-capability migration.

Still open: migrate the legacy optimistic global asset sync to per-item
versioned diffs, complete plugin/skill inventory and workflow capability
DTOs, and run real deployments after the user installs the updates.

### M5 — workflow routing and gateway-owned continuation

- Shared resolver honors explicit scenario binding/unsupported before single-workflow fallback. MCP exposes each configured scenario, with unknown engine capabilities labeled unverified.
- Actual named media counts drive video model discovery/preflight. Dynamic engine model catalog is not a concrete workflow descriptor: submit real media once, let engine select eligible workflow using LLM; no keyword/default-driven reroute. Actual execution receipts remain authoritative.
- H3 video/latent continuation uses a dedicated Media2API protocol; previous selected archive bytes + exact original gateway task (never canvas task ID), with version and content verification. Older gateways reject the dedicated endpoint rather than silently executing a normal generation.
- Existing asset bulk-sync cleanup, full live capability catalogue, local GPU verification remain separate work; no production migration.

### M6 — scoped global asset commands

- The browser no longer continuously uploads its complete asset library or
  deletes entries inferred from a stale list. Create, patch, delete and folder
  changes wait for the canonical Backend command response. Legacy composite
  display compatibility is read-only; WebDAV imports compare against the
  captured import baseline and do not delete omitted entries.
- Partial asset edits carry field-level baselines (including shared content
  bases). A concurrent change to the same field returns a structured conflict;
  unrelated changes survive. Stable operation receipts precede create-only
  collision checks. Browser write lanes and snapshot fences avoid stale
  receipt or event updates. Folder removal and asset relocation are atomic.
- The legacy explicit bulk API remains compatible for older external clients;
  this slice removes implicit Web bulk writes, not the legacy contract.
- Verified with temporary SQLite, HTTP/MCP regression coverage and a Chromium
  store harness that edits one item after an independent backend edit, checks
  the actual network write scope, removes a folder, deletes and reloads.
  No production data or model execution was used.

### M7 — declared model capabilities

- M6 published as 627568f. Browser model configuration, Backend validators,
  local model-list/detail proxy and MCP now consume the same pure capability
  normalization contract for ratio, resolution, duration, prompt limits,
  audio and image reference declarations. Explicit false/zero/empty and
  unknown remain distinguishable; camelCase and engine snake_case agree.
- MCP model discovery reports configured capabilities with an explicit source
  label. This is not a live engine probe; missing capability keys stay absent.
  The existing H3 default audio slot count and historical UI-only capability
  display fallback are preserved as consumer policies, not provider evidence.
- Updating model limits uses exact configured model identity, rather than
  writing a same-name model in another channel through a historical fallback.
  Missing identity is explained in Studio. Existing data and model selections
  are not modified. This is a shared configured capability slice, not a
  complete live engine catalog or a production GPU acceptance run.

### M8 — exact execution channel identity

- M7 published as 885ef69. New image, text and video execution and Studio
  video preflight use the same configured model identity resolver as Web
  readiness. Ambiguous bare names and explicitly removed model selections
  are rejected before provider submission, instead of picking a first
  channel. Existing unqualified builtin image/video tools remain supported.
- A qualified legacy channel with no stored inventory is explicitly distinct
  from a channel with an empty or changed model list. The former retains
  compatibility for existing receipts and installations; Web readiness still
  requires a registered selection. Historical display fallback is unchanged.
- Direct image/text credentials now remain with the selected channel. The
  global key cannot silently fill an empty selected-channel key. Configured
  gateway tokens cannot be forwarded to an unrelated environment override.
- Temporary SQLite/HTTP and synthetic engine tests cover model selection,
  preflight, no wrong-provider submissions, cancellation, restart recovery
  and receipt reuse. No live generation or runtime migration is involved.
