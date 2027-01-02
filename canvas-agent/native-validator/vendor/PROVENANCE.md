# Continuity validation dependency

`continuity_v2.py` is derived from the Apache-2.0 script `scripts/continuity_v2.py` of
[helishou/acheng-director-skill](https://github.com/helishou/acheng-director-skill)
at commit `5a8a08aabad784cef24b2f0cdf34bd341e77da92` (4.3.10).
The original SHA-256 is `1a5ea531051e7b02ee7f114c1c48f27495d982ace2905ab719c446b0f09f994e`.
It preserves the existing Canvas compatibility patches from `scripts/acheng/compat.py` at
Canvas commit `790f24571e002ab03f921429035772470a62b6a0`:

- Normalize missing Shot timeline/order and legacy script-block shape before replay, then project Subject v2 into the ledger.
- Restore context asset registry IDs for authentic scoped validator inputs.
- Keep the source digest tied to the original source.

The adapted script SHA-256 is `17d10d2032d9193eebc9be3eff856c17ec8f7aea36d8b35e3c2dde4146dfc0d5`.
The accompanying LICENSE and NOTICE retain the upstream terms and attribution.
Only Apache-licensed machine validation code is included; creative guidance, templates and skill documents are not distributed in this bundle.

The validator is packaged independently of the active third-party skill's identity.
Do not use its validation identity as a legacy engine or compilation receipt identity.
