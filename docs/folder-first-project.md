# Folder-first creative project (formats 1 and 2)

This is an opt-in offline authoring format with optional explicit local Backend execution. It does not replace the database authority of existing dramas. The offline CLI invokes no Backend, queue, worker, inference or archive upload. Existing project checkout remains unchanged. M3 provides an independent local visual **Folder project** entry, with the folder as its only creative authority; M4 connects one explicitly authorized Clip to the existing Backend video executor and records portable takes; M5 adds a conservative, independent legacy-copy pilot with verification and rollback to the untouched original.

## Layout

Create a new directory with `canvas project init ./show --id show --title "My show"`.
Edit the named files directly in UTF-8. JSON is extensible for creative prose and additional metadata; the listed fields are validated. Use portable paths, no symlinks/absolute paths/parent traversal, and stable IDs made of NFC letters/numbers plus `_` or `-` (no leading punctuation, no Windows reserved/device names). IDs may be readable Chinese names; the directory name is the creation-time ID and manual renaming is rejected as `IDENTITY_MISMATCH`. Within the same asset kind, two assets with the same normalized name are rejected as `DUPLICATE_NAME` (keep one asset and give other pictures as looks). The order of IDs in lists is the display order, never the identity.

```text
project.json
README.md
story/                            # ordinary Markdown, freely editable
assets/characters/hero/asset.json
assets/characters/hero/day.png
assets/characters/hero/night.png
assets/scenes/room/asset.json
assets/scenes/room/main.png
episodes/01-opening/episode.json
episodes/01-opening/script.md
episodes/01-opening/scenes/01-room.json
episodes/01-opening/prompts/clip-01.md
episodes/01-opening/selections.json
media/videos/selected.mp4          # optional
exports/
.canvas/{history,transactions,cache}/
```

`project.json`:
```json
{"formatVersion":1,"id":"show","title":"My show","episodes":["01-opening"]}
```

Optional project defaults `videoModel` (registered fixed workflow ID) and `videoSize` (exact `WIDTHxHEIGHT` pixels) are editable in Studio → Settings. Explicit Clip values override episode `defaults`, which override project defaults. Clearing the project value follows the engine default. The effective saved size enters the frozen Clip basis; changing it invalidates only inheriting Clips, without replacing selected videos or editing prompts. Request-level overrides remain explicit.

`assets/characters/hero/asset.json`:
```json
{"id":"hero","name":"Hero","kind":"character","defaultLook":"day","looks":{"day":{"portrait":"day.png"},"night":{"portrait":"night.png"}}}
```

A look can declare `portrait`, `fullbody`, `main`, `description`. Image paths are relative to the asset directory. Scene and prop assets use `kind:"scene"` or `kind:"prop"` and their look's `main`. An optional image file, once declared, must exist. A visible reference without required media is a validation error; unreferenced empty draft looks are allowed.

`assets/scenes/room/asset.json`:
```json
{"id":"room","name":"Room","kind":"scene","defaultLook":"main","looks":{"main":{"main":"main.png"}}}
```

`episodes/01-opening/episode.json`:
```json
{"id":"01-opening","title":"Episode 6","scenes":["01-room"]}
```

`episodes/01-opening/scenes/01-room.json`:
```json
{"id":"01-room","shots":[{"id":"shot-stable","duration":5,"characters":[{"assetId":"hero","presentation":"visible"}],"scene":{"assetId":"room"},"visual":"Hero stands by the window."}],"clips":[{"id":"clip-01","shotIds":["shot-stable"]}]}
```

`formatVersion:2` is required only where a Clip has an explicit `pictureOrder` list of `{assetId,purpose,shotIds,lookId?}` selectors, in actual Picture order. Migration emits this only for a uniquely proven non-default permutation of the same formal references (asset identity, original binding, planned purpose and exact archive bytes), e.g. scene, character, prop, another character. `lookId` is written only when one asset contributes several Pictures with the same purpose to the same shots (two archived looks of one character), because asset, purpose and shots alone cannot tell those slots apart; a `lookId` naming no live Picture is an explicit order conflict. Older readers reject v2 rather than silently misnumber images. The list orders current resolved shots and does not pin inherited looks or duplicate media. A changed or ambiguous membership/purpose requires review of the order before generation; an exact scene replacement updates its environment selectors in the same file transaction. Format 1 retains the existing category ordering.

Each authored shot belongs to one Clip in its scene; duration is seconds, per-Clip total <= 15s. Each scene and Clip ID is stable within an episode. Declare `presentation:"offscreen"` for voices without visual references. Use `props:[{"assetId":"prop-id"}]` for visible props. Keep actual dialogue/prose in the authored files. Scene, Clip, or episode cast rules can include `{"cast":{"hero":{"lookId":"night"}}}` (episode rules are under `defaults`). Shot asset uses optionally have `lookId`. Priority: shot > Clip > scene > episode > asset default. An explicit unknown look is rejected rather than substituted.

`prompts/clip-01.md`:
```text
{{character:hero.identity}} stands beside the window in {{scene:room}}.
```

The compiler returns text, the ordered Picture manifest and actual SHA-256 of reference bytes. It uses the existing shared Subject/Picture purpose and role resolver after looking up the folder hierarchy. `{{prop:prop-id}}`, `{{character:hero.body}}`, and `{{character:hero.identity@night}}` are supported when the actual binding exists. Tags inside H3 literal dialogue markers are unchanged. If an asset has more than one look in a Clip, unqualified ambiguous tags reject. Existing numeric Picture tags aren't silently remapped. Changing media reports affected prompts that need a human/Agent to check wardrobe and prose, not an asserted semantic contradiction.

`selections.json` is initially `{}`. A selection is a local playback intent, e.g. `{"clip-01":{"file":"media/videos/selected.mp4"}}`; optionally include the exact lowercase SHA-256. This does not prove historical upstream generation identity or publication. When a default changes, existing selections and bytes are retained.

## Preview, apply, recover

```sh
canvas project validate ./show --offline
canvas refs usage ./show --asset hero
canvas refs preview ./show --asset hero --look night > look.json
canvas refs apply ./show --plan look.json --edit-only
canvas refs compile ./show --episode 01-opening --clip clip-01
```

Add `--episode 01-opening` to preview for a new episode-scoped character override. The preview identifies changes, untouched targets, missing images and actual source file. A complete current dependency hash set (including media bytes) and the exact prospective content bind the plan. Changed source, dependency, newly discovered asset or altered plan must be previewed again; a forged plan must not expand the authorized edit. Reapply of the exact poststate is read-only. Subsequent edits use a fresh preview of the same directory, not a checkout. The single-file writer flushes the temporary file then atomically replaces the existing source; cooperating writers have an exclusive lock. Windows directory fsync and simultaneous writes by unrelated raw editors are not proven; do not edit concurrently during apply. After interruption verify that no original process still holds the project lock before removing the stale `.canvas/transactions/edit.lock`; retry the exact plan to determine original/committed state. Multi-file atomic plan apply is explicitly unsupported; no partial writes are performed. Ordinary direct text editing remains possible.

The initial integrity check hashes declared media (including selected videos) in chunks; byte volume matters. No large real-media benchmark or Windows native client acceptance is claimed. Ordinary file copy can relocate this format with its referenced media, but M5 provides an explicit legacy-copy pilot (see below).

## Existing database mode bridge

```sh
canvas refs episode-preview --episode ep-id --subject subject-id --from image:old --to image:new > ep-look.json
canvas refs episode-apply --plan ep-look.json --edit-only
```

Uses the existing production checkout (one HTTP read) and edit-only production ops (one transaction). It targets visible shots with one verified current identity binding from the exact existing node-selected source. Fixed looks, offscreen uses, ambiguous/current unverified bindings or independent image-purpose sets are excluded. Only current episode IDs, physical Clip IDs, archive evidence and initial per-Clip bases are accepted. The existing writer verifies the new look in the exact character catalog; the transaction verifies the archived media bytes and rejects any stale Clip basis atomically. The same plan ID returns the original receipt when retried. This is a bridge for existing database projects; the old store still owns explicit Shot look selectors. It is not a second active write authority, nor a migration to folder inheritance.

## M0 isolated acceptance

The repository's 26-Clip fixture includes 23 default followers, one pinned look, one offscreen-only use, and one unrelated character. Folder edit uses one creative-source replacement, no second write on exact replay, zero Backend/MCP/model requests and leaves selected media unchanged. The equivalent legacy test uses one formal checkout and one edit-only HTTP transaction for 23 scoped look changes, then checks exact replay and rejection of a stale batch, with zero tasks. Synthetic bytes and test SQLite are used, not a real show or a live engine. Measure real project wall time, token usage and archive volume before switching authority.


## M3 local visual authoring

Open **Folder project** on the homepage, enter the complete absolute path of an existing supported format-1 or format-2 project on the computer where Backend runs, and click Open. For a new empty project give an unused directory (existing parent) and title; it uses the same initializer as the CLI. Existing database dramas are still opened using their existing entries. The two types do not mirror or synchronize to one another.

The file workbench reads the exact source, displays stable episode/Clip/shot structure, previews ordered resolved references and plays a locally carried selected video. It edits existing project, story Markdown, asset manifests, episode manifests, scene JSON, prompt and selection files. New episode/asset structures can still be authored with a text editor/CLI and then reloaded; no full visual storyboard builder or automatic multi-Clip scheduling for folder projects is implied. Media is served only from a declared local image/video/audio file within the opened root; the route requires the local authenticated backend and does not expose arbitrary downloads or accept remote/untrusted forwarded requests. The managed desktop Backend proxy verifies the original loopback peer, Host, Origin and Backend credential; LAN listening can remain enabled. Deployment configurations requiring network tokens retain the separate filesystem restriction. File links are not permitted.

While the page is visible, it periodically checks actual text hashes and stat-versioned media hashes. Clean files update without reloading the page or resetting an unchanged clip player. Unsaved drafts retain their original basis. A save merges distinct JSON fields or existing ID-addressed shot rows using the shared three-way merge, and uses a verified single-file atomic edit. Same-field or competing structural changes retain both texts; explicitly choose the remote or local text after reviewing the conflict. Markdown simultaneous edits to the same file are conservatively treated as conflicts. The page retains its last valid snapshot when the project is broken or disk is unavailable; fixes can be reloaded. Drafts are isolated by the existing window owner and directory/project identity in browser storage; reopen the same folder to resume after refresh. Backend process restart requires reopening. If a raw editor races in the last filesystem rename window, the existing M2 limitation still applies. Multiple source-file writes are not a single atomic operation in this release.

Opening, refreshing, saving and resolving conflicts remain edit-only: no enqueue, publication, provider call, cross-project migration or generation. A locally selected video with no generation history is displayed as unverified provenance. Directory relocation and client acceptance on Windows remain to be tested.

## M4 explicit execution and portable video takes

Use the right-side **Execution & takes** panel of a selected Clip. Save the draft, select a configured video model and optional pixel size, review the exact compiled prompt, ordered image list and source duration, then explicitly confirm generation for that one Clip. The fixed workflow must attest execution-only capability and an enforceable revision through the existing engine; unsupported routes fail before sending a video request. There is no text-model rewrite, automatic retry with a new request ID, implicit full-episode generation, or automatic replacement of the selected video.

The same authenticated local Backend routes are available to CLI:

```sh
canvas folder models ./show
canvas folder preview ./show --episode ep --clip c --model 'engine-local::fixed' --size 864x480
canvas folder run ./show --episode ep --clip c --model 'engine-local::fixed' --size 864x480 --attempt-id UUID --basis INPUT_HASH --execution-only
canvas folder batch-preview ./show --episode ep --clips c,c2 --model 'engine-local::fixed' --size 864x480 > reviewed-batch.json
canvas folder batch-run ./show --plan reviewed-batch.json --execution-only
canvas folder history ./show --episode ep --clip c
canvas folder reclaim ./show --episode ep --clip c --attempt-id UUID
canvas folder capture ./show --episode ep --clip c --attempt-id UUID
canvas folder record-local ./show --episode ep --clip c
canvas folder adopt ./show --episode ep --clip c --take TAKE_UUID --selection-version SELECTION_VERSION
```

Use the real model identity returned by models, the preview's inputHash, a newly generated UUID per authorized attempt, and the exact original ID for retries after a disconnect. An immutable attempt record is published to .canvas/history before dispatch. It binds the source/compiled text, shots, reference ordering and hashes, duration, selected model, route digest and fixed workflow revision. The Backend's original task and events own status, cancellation, engine receipts, submission reconciliation and media staging; no duplicate canvas project or separate scheduler is created. The folder alone owns creative inputs and selected output. Repeating an admitted operation returns the original receipt even if the authored prompt subsequently changes. An interrupted registration without a task can resume the same reviewed input on the original Backend; an unresolved original attempt blocks a different attempt. Restoring historical database backups or moving an in-flight directory is not a way to prove that an original task was never submitted.

The episode header also offers **Batch generation**: choose explicit Clip IDs (1–64), review each exact preflight, then submit the passing subset. Blocked rows are excluded and exposed, not silently repaired. The reviewed plan binds the original local Backend and folder identity, per-Clip request hashes and attempt IDs; replays return original receipts, including across Backend restart. Changed inputs fail independently without undoing successful siblings. Keep the plan file or reopen the same UI review to recover after a disconnect; discarding it and creating a new plan explicitly authorizes new attempts rather than retries. Existing selections remain unchanged.

On success use **Archive to folder** to copy the exact Backend video into media/videos under its verified content digest. This checks original task, fixed workflow receipt, Picture fingerprints and archive bytes; it does not generate again. Then preview and select a take explicitly. Any previously selected local video is preserved as a portable historical take with unknown generation provenance; adopting a new or old take changes only the exact Clip selection in selections.json through the single-file compare-and-swap writer and does not rewrite creative inputs. If inputs have changed, the history exposes the older-input status. Historical takes and their byte hashes can be carried with the project, but the original task evidence is verified only when the original directory and Backend task database are available. A raw external editor can replace or delete files independently; the system does not claim to intercept those writes.

M4 supports single-Clip MP4/WebM results and ordinary ordered image references. Advanced workflow field overrides, timeline/episode assembly, automatic continuous production, full archival migration, real provider/GPU execution and Windows relocation are outside this pilot's verified scope. Tests use actual HTTP, the normal dispatcher, temporary SQLite, isolated files, a simulated engine and browser; no production data or real inference.


## Adjacent Clip continuity

A folder episode may declare `boundaries` in episode.json with `from`, `to`, `tailFrame`, `motionContext`, optional `videoContinuation`, and `reason`, matching the database authoring contract. Inspect it from the Studio continuity card or `canvas project continuity DIR --episode EP_ID` offline. A missing decision is visibly unreviewed, not an inferred cut. Conflicting or nonadjacent edges are reported. Dependent Clip execution is blocked when the folder executor cannot supply the declared context; independent targets continue. Explicit cut decisions are part of the frozen Clip input. This check does not certify actual visual or audio continuity. Migration preserves formal edges and blocks unmatched live continuation rather than losing it. Actual tail, Motion Context and video-extension execution in folder mode still need support and verification.

## M5 legacy database copy and verification

Run these commands against the authenticated local Backend that owns the original project. Select explicit stable episode IDs (or omit the episode option to inspect the whole drama). Pause the original production and finish or reconcile active tasks first; preview will report blocking conditions.

```sh
canvas folder migrate-preview /absolute/new-folder --drama drama-id --episodes ep-id
canvas folder migrate-copy /absolute/new-folder --drama drama-id --episodes ep-id --basis HASH
canvas folder migrate-verify /absolute/new-folder
```

Review the returned blocking issues, warning list, counts and planHash before copying. One preview reports every independent problem class: each blocking entry carries a stable `code` (for example `PIPELINE_RUNNING`, `REFERENCE_PICTURE_UNAVAILABLE`, `MEDIA_MISSING_OR_CHANGED`) and `blockingSummary` counts them per class; only a Clip whose own mapping reported an issue is left out of the final validation, so a running pipeline, a changed archive and an unmappable reference appear together instead of one layer per run. The destination must be unused, its parent must exist, and the same frozen source basis is required. Copied directories use readable IDs (Chinese allowed): assets by name, episodes `NN-title`, chapters `000001-第NN章-标题`, scenes `NN-sceneName`, clips `clip-NN`; same-name subjects of the same kind merge into one asset with multiple looks (recording `legacySubjectIds`/`legacyEntities`), cross-kind same names are split with a kind suffix, and every look keeps a display name. The original SQLite drama, revisions, selected takes and task history remain unchanged. The copy models exactly the Pictures the original compiler produced for each Clip: every current Picture, selected take, release, final video and formal/published asset must exist with its recorded digest, and the folder's own resolver must reproduce the same Picture identities and order, otherwise the copy is blocked rather than guessed. Legacy authoring is mapped without inventing content and reported as warnings: references without binding IDs, Subjects typed `animal`/`other` or missing from the registry, several Pictures of one Subject (separate looks, or a separate asset per folder kind when the compiled roles differ across Clips), Subject-less Pictures (blocking, storyboard, keyframe) as prop assets, `first_frame` usage as an ordinary reference, a visible Subject whose picture is gone as no entry, state-context Subjects with pictures as visible, a recurring narrative scene as separate scene runs that keep the original Clip order, a continuation enabled on the live physical Clip but absent from the formal source as a promoted adjacent edge, and an authored Prompt naming a Picture the original could not compile either as a flag the folder raises at execution. Historical generation-log receipts whose archive bytes changed or disappeared are copied verbatim with a warning. Existing text is preserved, and the normal folder editor opens the resulting directory. Historical generator receipts, release selections, take records (including removed Clips), source snapshots and original final-media references are retained in the private migration archive. Current representable video takes appear in the selection history as imported local evidence, never as verified new engine execution. See migration.json for original archive mapping. Keep the migration folder private: original snapshots may contain private prompts, paths and provider metadata.

Verify reports changed or missing files and whether the folder is still structurally valid, plus whether the original project is available and matches the migration baseline. It does not undo intentional edits or copy them back into SQLite. Rollback means reopening the untouched original database drama through its normal entry. No automatic authority switch, destruction, scheduling, full database restore, bidirectional synchronization or new inference occurs. Do not run the same original and copied episode simultaneously. Incomplete staging is retained for inspection. Unused shared-library assets, advanced reference purposes/continuation execution, unrepresented historical editing layouts and full final timeline reconstruction have not been validated. Tests use synthetic media and real temporary SQLite/HTTP/CLI, including the legacy shapes above; one real Windows production drama has been copied from a zero-blocking preview, which is evidence for that drama only. Pause the original pipeline and pass a zero-blocking preview before any production migration.


## M6 native Windows reliability

New copied media are flushed through a writable handle before publication, including the legacy migration staging copy. A failed flush or locked destination is an explicit error, not an accepted edit; the original selection/source remains intact, and an exact retry is safe. Temporary history/media files do not become takes after interruption. Directory junctions and file symlinks remain rejected; file-link creation tests report a skip only on Windows lacking the operating-system privilege; the independent junction, path traversal, reserved-name and destination-type checks still run. Native Windows CI runs the actual local filesystem, HTTP and CLI tests in temporary directories. No production data is used, and the Windows job result must be checked before real migration.


## M7 migration rehearsal: preserve inherited looks

A copied character whose original formal identity is node-selected and passes the shared workspace-default identity contract can inherit an episode default instead of freezing every shot to the same look. Every selected-result, state-dependent or independent-purpose look stays explicit; conflicting archived looks for an inherited identity stay pinned and produce a warning. Offscreen voice maps to an offscreen character (no reference image), and a scene carried as state context preserves its actual environment reference. The exact original reference identities, byte digests and order are still checked before publication. In the 26-Clip SQLite/HTTP rehearsal, one episode-default file edit changes 23 inherited references, preserves the pinned look, offscreen voice, unrelated Clip, original prompts and historical selections, and replays without another write. These are independent synthetic fixtures, not acceptance of the user's production drama.

## M8–M9 Studio integration and offline round trip

Open the folder mode inside the common Studio at `/drama-studio?source=folder` (the old `/folder-project` URL redirects). The database mode remains available, with no mirror or shared writable project state. The same resizable segment layout now supports direct shot visual/action/camera text changes using the existing edit-only atomic file writer. Full source editing remains available for advanced fields. Default-look and narrative-scene environment changes use the existing resolver in the UI, preview affected Clips and preserve old selections and prose. The current Clip uses the existing task lifecycle for an explicitly requested cancellation. On reopening, the exact previously opened project identity is restored for the same Backend. Expired sessions reconnect only to that same source; local drafts retain their baseline for merge, and no execution is resumed automatically.

The same delivery is available without opening Studio: `canvas folder handoff DIR --episode EP --preview`, then `canvas folder handoff DIR --episode EP --zip FILE --revision HASH` (add `--allow-stale` only after reviewing historical/unknown inputs).

Jianying delivery builds the existing portable ZIP draft from the complete episode's ordered selected videos and measured media lengths. Changed or missing archived bytes, missing segments, and unknown duration prevent export. Old or unknown-input videos require explicit review; the manifest distinguishes digest verification from input provenance. Current authored dialogue and exact timing references are projected onto measured video only when the same selected take is bound to the current input, with a review report for unresolved dialogue. Authored timing is not ASR; historical SRT stays archive-only. Migrated formal utterances and frame rate are retained with the shots. Use the normal Jianying editor for postproduction. This does not yet establish feature parity with the existing database Studio's continuity ledger, visual QA, advanced generation settings, full production scheduling or incremental Jianying subtitle delivery.

## M10 convergence boundary

The legacy folder URL is a compatibility redirect to Studio; existing database workspaces and historical data remain available. Do not retire formal database services, old task receipts, or compatibility adapters while existing database dramas depend on them. Remove only demonstrably redundant entries after production acceptance, not the alternate authority itself. Native Windows tests and a real independent project migration/controlled trial are still required before describing production parity as complete.


A new folder attempt reserves its identity in the original Backend before the portable journal is written. If interrupted before task admission, the same unchanged request can resume. If the authored input has since changed, use `canvas folder close-unsubmitted DIR --episode EP --clip CLIP --attempt-id UUID` (or the matching Studio action). The original executor closes only its exact durable reserved identity and atomically fences future admission; admitted, pruned, relocated, or pre-upgrade unknown records remain subject to original-receipt reconciliation. The old attempt and all selections remain in history; a new generation requires separate explicit review.


Opening a complete existing runtime database for the first time with the folder admission fence is a schema change even when the version label remains v56. The Backend takes and integrity-checks a separate pre-folder-admission SQLite snapshot before installation; on a read-only research/migration preview use a separate copy or an already-running Backend. Before a real Windows rollout, independently verify the startup database and backup receipt.

## M10 edit history and concurrent selections (first safety batch)

Keep a checkpoint before handing a directory to an external editor or several Agents:

```bash
canvas edit-history checkpoint DIR
canvas edit-history list DIR
canvas edit-history diff DIR --snapshot ID
canvas edit-history restore-preview DIR --snapshot ID --episode EP_ID
canvas edit-history restore-apply DIR --plan PLAN.json --edit-only
```

The diff command diagnoses missing, changed and newly added formal sources without requiring the entire project to validate; retired historical prompts remain distinct from active prompts. Review the printed plan and save it as PLAN.json before applying. The recovery operation restores **missing** historical prompt files with verified identity and bytes; it does not replace existing newer prose or media. Formal transactions preserve content-addressed authoring history in .canvas/history/edits. Direct external edits are not automatically intercepted, and changes made entirely offline before any checkpoint may be unrecoverable. Do not clear history to resolve an edit conflict.

Use the target Clip's selectionVersion from `canvas folder history` for normal take adoption (`--selection-version`). An older client's whole-file `--basis` remains supported but is more restrictive. Independent target selections do not conflict merely because they share selections.json. A real same-target conflict requires reviewing the new selection; the attempted Take remains archived.

## M10 production lifecycle, structural editing and timing

New admitted folder tasks have durable capture intents in the original local Backend. A successful verified task is copied to the portable archive automatically, including after Backend restart, without resubmission. Explicit `capture` remains available for older attempts or manual recovery. To permit adoption only when both the frozen Clip source and previous selection still match, use the reviewed `selectionVersion` from the single-Clip preview:

```bash
canvas folder run DIR --episode EP --clip CLIP --model MODEL --attempt-id UUID --basis INPUT_HASH --execution-only --select-if-unchanged --selection-version VERSION
canvas folder batch-preview DIR --episode EP --clips CLIPS --model MODEL --select-if-unchanged > reviewed.json
canvas folder batch-run DIR --plan reviewed.json --execution-only
```

The default archives without changing selections. A changed prompt or selection makes the new video a historical candidate; the current user selection is preserved. Pending captures depend on the original directory and archived task records; unavailable directories or evidence are reported, never retried as generation.

`canvas generate plan DIR --episode EP` reports explicit dependency edges and bounded preview groups (up to 64 independent candidates per group). A verified portable predecessor selection alone is not proof of a usable tail artifact. For a tail-only edge, the original Backend may now verify the selected predecessor and its original task, decode the last actual frame, and pin its SHA-256 into the preview for a fixed native Tela driver with a dedicated first_frame slot. This does not consume an ordinary Picture slot. A changed predecessor refuses stale submission or conditional adoption; motion context, video continuation and unsupported drivers remain blocked. Offline planning still requires a live Backend preview; it does not automatically release dependent tasks.

The new `canvas structure split-clip-preview DIR --request REQUEST.json` / `canvas structure split-clip-apply DIR --plan PLAN.json --edit-only` operation splits at an interior stable shot boundary. It requires two new stable Clip IDs, two explicitly authored prompts and a cut reason; any opaque or unwrapped legacy source requiring review must be explicitly acknowledged. The original full-length Clip becomes immutable lineage with its old prompt, selection and takes preserved. It cannot masquerade as a new shorter take. An interrupted structural journal blocks ordinary reads and edits until the same plan completes. Adjacent same-scene Clip merge, silent shot split, and same-scene Clip move are available using `structure merge-clips-preview/apply`, `split-shot-preview/apply` and `move-clip-preview/apply`, each with an explicit request/plan and edit-only confirmation. The operations create new identities when source inputs change, preserve old selection history and validate dialogue, shot duration, reference and continuity constraints. Ambiguous timed-dialogue decomposition and moves that break an existing verified continuation are rejected. Cross-scene/episode operations and the retired-history browser remain future work.

For new authored prompts, optionally place this version marker and JSON in the existing `.md` prompt file (legacy Markdown is unchanged):

```text
<!-- canvas:structured-prompt:v1 -->
{"header":"summary: ...","shots":[{"shotId":"SHOT_ID","text":"Authored action and dialogue."}],"footer":"overall_soundscape: ..."}
```

For H3 speech within one Clip, use the top-level `crossShotDialogue` array. See the [authoring example](../.agents/skills/director-assistant/references/canvas-project-authoring.md). All speech for that request, including single-shot replies, goes in the array. Keep visual blocks free of manual speech wrappers and voice numbers. The Studio segment prompt tab edits these lines in the existing draft. Apply the line to the draft, then save the segment. Unmarked prompts are never converted on open.

- Use a stable `utteranceId` and speaker. A formal record can supply the words. Otherwise supply `sourceText`. Each consecutive part has a `shotId` and either literal `text` or a half-open Unicode code-point `range`. The full text must match. The compiler pairs `<scenetrans>` at cuts and numbers voices by first audible time. This does not join audio across independent requests.
- `startMs` is relative to the first shot and `endMs` to the last. Use both for explicit timing. Formal frame windows take precedence. Timed replies may share a shot without overlapping. Mark offscreen speech with `offscreen`, optionally identify the listener. Supported kinds are dialogue, narration, inner and system. Warnings are estimates, not audio verification. Delivery uses explicit timing only with verified input and frame-aligned shots. It never exports speech control markers as subtitle text.
- A reviewed `split-shot-preview` request may set `splitDialogue:true` for a single-shot Clip with one exact, untimed `dialogues` row and one matching original speech wrapper. Supply the two new shots with the original row on the first only, unchanged bindings and scene context, new stable IDs, and a structured successor prompt with two parts. Retain the original total duration. Superseded migration fields stay in lineage. Ambiguous metadata and timed speech are rejected. This operation does not adopt an old video for a new input.

Stable shot IDs and order must match the formal Clip. New speech timings round cumulative cut positions to milliseconds. Unmarked handwritten prompts are preserved; do not bulk-convert them heuristically.

Ordinary media streaming uses the last validated session's exact media path/digest authorization or an exact per-Clip history receipt and verifies only the requested file. Changing source or media still requires the normal refresh, and production boundaries continue to revalidate actual bytes. The isolated 100-Clip generation planning regression verifies one shared reference resolution instead of 100, with identical per-Clip digests. Full-project write/initial-open and large-archive capture remain potential performance bottlenecks; no real SSD latency claim is made yet.

`canvas project media-usage DIR` and `canvas project gc-preview DIR` scan existing media and references read-only. Current selections, asset looks, historic takes (including retired Clips), frozen attempt inputs, migration archives and exports stay protected. Identical bytes and physical hardlinks are separately reported. An unknown/unreferenced file is merely a review candidate: `releasableBytes` remains zero until external references and retention decisions can be proven. There is no delete action.

The original Studio exposes Recovery History when folder open or refresh detects invalid sources. It is available before a complete project open; choose a verified snapshot, inspect differences, preview a single episode, then explicitly restore only the exact missing prompts. Pending ordinary or structural journals block official project reads until the original transaction is recovered; arbitrary external filesystems are not transactional.

The folder review panel reads only folder project quality receipts and selected byte evidence. Manual visual/audio decisions are recorded separately in portable history, bound to the exact selected Take, current/frozen input identity, and tail predecessor basis. Changed input/selection marks old review stale without removing receipts. It is not automated ASR, model vision, or an authenticated engine attestation. `input-outdated` advisory reads cache exact file signatures (device, inode, size, nanosecond mtime/ctime) and compiled Clip bases. A 392-Clip fixture measured zero unchanged source reads/compiles, one after editing one Prompt, two after changing their shared image. Formal generation, adoption, migration, and delivery continue fresh byte verification.

### M10.10 durable unattended production

File projects can submit an explicitly reviewed, immutable multi-episode plan to the local Backend. The existing Studio production panel offers the same preview, start, progress, exceptions, pause, resume and cancel-remaining actions. Use stable episode IDs, not display numbers:

```bash
canvas production preview DIR --episodes EP1,EP2 --model MODEL [--size WxH] > reviewed.json
canvas production preview DIR --episode EP --clips CLIP1,CLIP2 --model MODEL > retry-review.json
canvas production start DIR --plan reviewed.json --execution-only
canvas production status DIR
canvas production status DIR --plan-id PLAN_ID
canvas production pause DIR --plan-id PLAN_ID
canvas production resume DIR --plan-id PLAN_ID
canvas production cancel DIR --plan-id PLAN_ID
```

The Backend stores the exact reviewed creative inputs, route revision, selection version and deterministic attempt IDs. It admits tasks through the existing execution service, captures successful media, and adopts only if input and selection still match. A dependent clip only releases after the exact preceding selection is verified; already-current selections require matching input, archived bytes and original engine receipt. Supported native Tela tail-only dependencies use the decoded predecessor frame. Motion context and unsupported continuation are explicitly blocked. Independent clips can proceed when another chain fails or has an unknown result. Pause/cancel stop new admissions; already admitted tasks still settle and retain their receipts. Closing the browser or Agent has no effect on a running Backend; restarting the same local Backend resumes its original plan. The original folder and runtime database must remain available. No new attempt is automatically created for an uncertain submission. A fresh reviewed plan is a separate deliberate production decision, not a replay of the previous attempt. Re-review explicitly selected failed clips with --episode and --clips; unresolved original attempts remain blocked even after cancellation.

A controlled 300-Clip/3-episode temporary SQLite test checks unique admissions, pause/restart identity, unknown receipts, failed downstream chains and independent progress. This is not real GPU throughput or visual-quality acceptance.

### M10.11 formal directing policy

Project and episode manifests may contain optional `directingRules` (validated against the same formal policy schema). Episode settings override project fields; absent fields use evaluation defaults. Historical creation-time policy remains unknown unless explicit evidence exists. Studio's existing settings section supports CAS saves; exact media and authoring files stay unchanged.

```bash
canvas rules inspect DIR --episode EP
canvas storyboard budget DIR --episode EP
canvas storyboard context DIR --episode EP --clips CLIP1,CLIP2
canvas storyboard audit DIR --episode EP
```
The audit separates formal Shot timing, Clip duration, estimated dialogue timing, and exact structured-prompt identity. Legacy free text remains unverifiable, never automatically rewritten. Only deterministic target errors block file execution; advisory rhythm deviations remain visible in reviewed unattended plans. Existing file structure preview/apply operations remain the path for deliberate editing. Actual media cut detection and ASR are distinct future verification work.

### Saved video models

The common Studio's single-Clip and batch video-model selectors save the explicit override in the corresponding scene JSON Clip using the ordinary recoverable folder edit transaction. Clearing the override follows episode defaults, project default, then the Backend's H3 default. Setting a model never submits media or changes selected videos. New migrations preserve known effective model assignments from the ordinary Studio. An empty model field in the execution review uses each Clip's saved effective model, including mixed batches and episode plans; choosing a model in that review is an explicit temporary override. Reviewed saved-model requests conflict if the effective model changes before admission; completed attempts still replay their original receipt.

### M11 isolated Clip refinement (video-only adoption)

Open a formal Clip's refinement action in the common Studio. It seeds one independent ordinary H3 canvas with the resolved reference images, compiled prompt and effective model, retaining the experiment when reopened. The source folder remains authoritative and is not changed by canvas edits or generation. Returning to Studio shows candidates only when the exact successful H3 child task, generation log and archive digest match. Explicit video-only adoption copies the verified media to the portable archive, records distinct experiment provenance and measured video duration, then changes only the reviewed Clip selection. Existing selected media are preserved; Studio history uses the official folder take endpoint and can reselect archived videos. The source prompt, shots, references and model are not implicitly changed. Experimental candidate inputs are not certified as matching the current formal source. Selective authoring writeback beyond video-only adoption remains a separate feature.

M11 selective adoption additionally allows choosing the candidate's frozen prompt, reference order and exactly identified registered look, video model, and actual request size; each is independently optional. The review compares the prospective formal input and rejects missing media identity, changes to structured shot boundaries or dialogue, and unsupported reference membership. Existing look defaults outside the Clip stay unchanged. An explicitly combined video adoption preserves the previous take and commits the chosen source files and selection together through the recoverable folder edit journal. Saved video size is consumed by the single, batch, and whole-episode execution planners when no explicit request size overrides it. Arbitrary unregistered media/semantic relationships and engine-specific unsupported parameters still require formal authoring rather than guessing.
