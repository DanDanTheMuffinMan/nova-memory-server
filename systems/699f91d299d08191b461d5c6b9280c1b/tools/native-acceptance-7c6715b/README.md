# Retained combined native acceptance sources (7c6715b)

These are the revised executable sources and tests from the December 5 r2 combined acceptance package. The preflight now rejects uncoercible registry version values using the same normalization expression as the exact candidate. The original package is superseded; the candidate and private build are unchanged. The private compiled binary archive is intentionally NOT stored in this public repository.

Recover the exact original GitHub Actions artifact using your authorized account: https://github.com/UNOVA420/UNOVA/actions/runs/47507192562/artifacts/15927262122 . Its observed expiration is 2026-12-19T10:03:34Z. Save the original ZIP, without unpacking or altering it, as github-actions-artifact-15927262122.zip beside these four source files in a new private directory. Preserve normal download quarantine metadata. If the artifact expires, do not substitute a different build under this name; establish a newly verified candidate and update all pins under review.

Expected SHA-256:

- acceptance_gate.py: bcf93e57602aa950653fbfa4fd37adc9df40b7da7828e13469f02ed008f9dd34
- test_acceptance.py: e96f7255241d929e74d5b7a97365206383d4a82b8dbd812869ea1e463d6ab262
- auth-registry-preflight.cjs: 835f3b0410aee174b8ac91a0175720adc4f1e3c70436dd8dff4a65024f138e28
- github-actions-artifact-15927262122.zip: b0696a63ebd642a1f007e11809bfc87c837af7235884dba9074bb084cbaa77f0

Inspect sources and compare SHA-256 before execution. Run with Python 3.11+ and an explicitly trusted installed Node executable. Synthetic test commands:

    node auth-registry-preflight.cjs --self-test
    python3 -B test_acceptance.py

On an authorized owned Mac, confirm the actual configured registry path without creating any registry or marker. Prepare-only command:

    python3 -I -S -B acceptance_gate.py /absolute/confirmed/auth_tokens.json --node /absolute/trusted/node

Require COMBINED_PREPARE_PASS. Only after review on authorized Apple Silicon macOS, explicitly add --native. Require REGISTRY_AND_NATIVE_SMOKE_PASS, native_policy_verified=true, binary_executed=true. The gate requires normal download quarantine, enabled assessments, strict codesign and successful spctl execution assessment. Never fabricate quarantine metadata, disable assessments, remove quarantine, override Gatekeeper, or install the private build as production. Policy refusal requires a legitimate approved signing/release route. The ad-hoc signature does not establish publisher trust or notarization.

Both launch_authorized and runtime_verified intentionally remain false; this is not service, live inference or deployment acceptance. Native blocked receipts report binary_executed=null because a smoke command may have run. Linux policy tests are modeled, not macOS acceptance. Rollback: discard the private directory; retain the current installation and registry. This source retention does not recreate the original ZIP byte-for-byte or extend artifact retention.
