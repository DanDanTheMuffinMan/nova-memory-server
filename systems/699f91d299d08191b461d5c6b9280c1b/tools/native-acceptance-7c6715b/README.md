# Retained combined native acceptance sources (7c6715b)

These are the byte-identical executable sources and tests from the December 5 combined acceptance package. The private compiled binary archive is intentionally NOT stored in this public repository.

Recover the exact original GitHub Actions artifact using your authorized account: https://github.com/UNOVA420/UNOVA/actions/runs/47507192562/artifacts/15927262122 . Its observed expiration is 2026-12-19T10:03:34Z. Save the original ZIP, without unpacking or altering it, as github-actions-artifact-15927262122.zip beside these four source files in a new private directory. Preserve normal download quarantine metadata. If the artifact expires, do not substitute a different build under this name; establish a newly verified candidate and update all pins under review.

Expected SHA-256:

- acceptance_gate.py: 87e1134847d7d727aff22fa759d9cf022bafc765fd92cf71137868e0fda060ef
- test_acceptance.py: e765f47597f5f29b66e4e294e1530416689f0c25f8de9c08a75270b32b59afd7
- auth-registry-preflight.cjs: 9f0ff8d12da263ac6ded75b88a3abb8d95d5b3a9a533b30d5f9ac47b632ed182
- github-actions-artifact-15927262122.zip: b0696a63ebd642a1f007e11809bfc87c837af7235884dba9074bb084cbaa77f0

Inspect sources and compare SHA-256 before execution. Run with Python 3.11+ and an explicitly trusted installed Node executable. Synthetic test commands:

    node auth-registry-preflight.cjs --self-test
    python3 -B test_acceptance.py

On an authorized owned Mac, confirm the actual configured registry path without creating any registry or marker. Prepare-only command:

    python3 -I -S -B acceptance_gate.py /absolute/confirmed/auth_tokens.json --node /absolute/trusted/node

Require COMBINED_PREPARE_PASS. Only after review on authorized Apple Silicon macOS, explicitly add --native. Require REGISTRY_AND_NATIVE_SMOKE_PASS, native_policy_verified=true, binary_executed=true. The gate requires normal download quarantine, enabled assessments, strict codesign and successful spctl execution assessment. Never fabricate quarantine metadata, disable assessments, remove quarantine, override Gatekeeper, or install the private build as production. Policy refusal requires a legitimate approved signing/release route. The ad-hoc signature does not establish publisher trust or notarization.

Both launch_authorized and runtime_verified intentionally remain false; this is not service, live inference or deployment acceptance. Native blocked receipts report binary_executed=null because a smoke command may have run. Linux policy tests are modeled, not macOS acceptance. Rollback: discard the private directory; retain the current installation and registry. This source retention does not recreate the original ZIP byte-for-byte or extend artifact retention.
