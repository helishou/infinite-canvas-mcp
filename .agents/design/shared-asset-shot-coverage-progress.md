# Shared assets and shot coverage — first implementation batch

Implemented:
- Read-only drama coverage endpoint reports structured Shot/subject/scene/prop demands, unregistered and ambiguous references, current verified shared source catalogue. It can read only the catalogue when preparing a source.
- Incremental extraction runs before image jobs for partial plans; missing card materialization is keyed by the existing plan. Explicit registry-only entities can be attached to a verified shared source without replacing their existing registry row.
- New extracted asset registration uses the existing library write and shared production command, then the episode's explicit sharedSource operation. Same ID is reusable; a name-only collision is reported for resolution. Existing independently owned plans are not silently promoted or migrated.
- Asset stage checks unresolved Shot demand before completing. Shared image generation checks the source again and coalesces in-process concurrent generation for the same source identity.
- Prop target IDs, explicit voice-only cast and scene membership are preserved. Names mentioned only in dialogue do not count as visual cast.

Remaining:
- Whole-drama semantic extraction and persisted model-selected canonical IDs for assets not already linked by ID; explicit ambiguity recovery UX for all types.
- Existing local plan promotion/migration requires audited stable source mapping and backup; no production data touched here.
- Reference-capability-driven segmentation/splitting and pre-submit exact required picture completeness (including formal override semantics), durable cross-restart asset generation claims and P1 audio/video acceptance remain unimplemented.
- Real four-episode acceptance and GPU execution remain to be verified in the user's installation.
