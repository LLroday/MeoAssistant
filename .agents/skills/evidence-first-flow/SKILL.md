---
name: evidence-first-flow
description: >-
  Evidence-first, multimodal, baseline-driven workflow for creating and iterating
  complex or high-dynamic automation flows in MeoAssistant without hallucinating
  app/game mechanics. Activate whenever building or upgrading a complex flow
  (real-time combat, racing, QTE, multi-stage strategy, or poorly documented UI).
---

# Evidence-First & Multimodal Flow Authoring Procedure

Follow this workflow to move fast (delivering runnable iterable samples early) while eliminating hallucinated mechanics, noisy single-modality triggers, and self-congratulatory "it didn't crash" deliveries.

## Phase 1: Recon & Knowledge Verification Audit
1. Call `list_project_knowledge({ project_id })`, `list_flows`, and `list_baseline_benchmarks({ project_id })`.
2. **Respect verification tiers**:
   - Trust `verified_user` / `verified_doc` / `verified_probe` entries as ground truth.
   - Treat `hypothesis` entries as **unverified leads only** — never hardcode fragile combat/policy logic on top of them without verification.

## Phase 2: Sampling-First & Modality Audit (Before Writing Any Rules)
Before choosing sensors, explicitly audit all available signal modalities:
1. **Visual Static/Spatial**: `bar_fill`, `radial_fill`, `hsv_ratio`, `hsv_blobs`, `flash_spike`, narrow-ROI OCR.
2. **Temporal Visual**: `roi_diff` (per-slot frame-diff / EMA for blinking indicators, QTE rings, pulsing icons).
3. **OS / Input State**: `cursor_state` (`<0.1ms` cursor visibility, `pointerLocked`, `cursorHash` for instant menu/modal/3D-mode detection).
4. **Process-Isolated Audio (WASAPI)**: `meo.audio.start({ mode: "auto" })` + `audio_rms_spike`, `audio_band_energy`, `audio_template_match` (critical for attack telegraphs, warning chimes, rhythm cues, and off-screen events).
5. **Cross-Modal Temporal Fusion**: `fusions` (`coincide` / `sequence` over `windowMs`) to combine audio + visual cues and eliminate false positives from noisy VFX.
6. **Gap Check**: If a needed sampling/actuation channel does not exist in the engine, inform the user clearly about the capability boundary (only switch to `engine-first-rfc` / `docs/dev/ENGINE_GAPS.md` when the user explicitly asks to develop the engine itself).

## Phase 3: Multi-Channel Mechanics Grounding (Zero Guessing)
Ground real controls and mechanics using all applicable channels:
1. **In-App Authority**: Use `explore_action` to inspect Settings → Keybindings / Help / Tutorial pages with OCR (supplement with authoritative public docs when helpful).
2. **Causal Action Probing**: Run `probe_action_effect({ window_title, action, key, watch_regions, sensors })` on candidate keys/holds/clicks to prove real visual/HUD effects and latency — immediately discard dead/no-op keys.
3. **Human Multimodal Demo & Automatic Signal Discovery**:
   - Record 30–60s of real human play via `start_demo_recording({ window_title, project, record_audio: true, fps: 12 })` → `stop_demo_recording`.
   - Run `analyze_demo_triggers({ demo_id, target_key })` to auto-discover Top-K visual grid ROIs and Top-K audio frequency bands that surge right before the human presses key actions.
   - Run `evaluate_sensors_on_demo({ demo_id, sensors, fusions, positive_keys })` offline to compare visual-only vs audio-only vs cross-modal fusion Precision/Recall/F1 before live deployment.
4. **Knowledge Consolidation**: Persist confirmed mechanics via `upsert_project_knowledge({ verification, evidence, supersedes })` so old `hypothesis` entries are cleanly replaced and zero conflicts remain.

## Phase 4: Baseline Capture (Objective Quality Anchor)
Before optimizing, anchor objective quality using `save_baseline_benchmark`:
- Record `source: "builtin_auto"` (if the target app/game has a built-in auto mode) and/or `source: "human_demo"` (from the recorded human demonstration).
- Capture meaningful domain metrics (e.g., `duration_sec`, `success`, `hp_remaining_pct`, `deaths`, `actions_per_min`, `efficiency_score`), NOT just loop FPS.

## Phase 5: Build with Multi-Track Architecture & Rule Efficacy Telemetry
- Use `meo.rt.createController` with **parallel tracks** (`track: "action" | "movement" | "camera"`) and non-blocking micro-step `move_relative` so movement/camera never stall perception or action execution; reserve `interrupt: true, interruptTracks: "all"` for true full-body hard interrupts.
- Always pair `meo.audio.start(...)` with `try { ... } finally { await meo.audio.stop(); }`.
- Tag every rule with `confidence: "verified" | "heuristic"` and, wherever observable, attach `verifyEffect(before, after)` + `verifyAfterMs` so every run reports objective `ruleEfficacy` and `maturity`.
- Run `validate_flow` to clear all errors and address actionable warnings.

## Phase 6: Offline Ground-Truth Gate, Layered Live Visual Proof & Continual Distillation
1. **Offline Ground-Truth Gate First**: Before running live experiments with new vision/heading/state-anchor heuristics, verify them offline on saved positive + negative real screenshots (e.g., `<5°` heading error, `0%` false-positive rate).
2. **Verify Prerequisite Harness First**: Never test complex upper-layer combat/policy on top of an unverified 2D navigation/entry/exit harness. Verify the 2D navigation + engagement + safe-exit harness independently with visual screenshots at every stage (and NEVER use blind `else { press ESC }` fallbacks!).
3. **Visual-Proof Fail-Fast & Single-Fix `reload_engine`**: During live tests, ALWAYS inspect real screenshots (`watch_run(include_screenshot=true)` or phase captures). Abort within 15–20s if the screen deviates — never blind-poll text logs for minutes. After each engine fix, call `reload_engine` (~30ms hot-reload / zero-UAC `full_restart=true`) and re-verify immediately.
4. Run live tests and call `compare_run_with_baseline({ baseline_id, metrics })`.
5. **Continual Playbook Distillation**: Persist verified app mechanics into `project.knowledge` (and when working as an engine developer, distill engine lessons into `docs/dev/DESIGN_PRINCIPLES.md` / `docs/dev/ENGINE_GAPS.md`).
6. **Honest Maturity Disclosure (Mandatory on every delivery)**:
   - Clearly separate **verified reliable parts** vs **remaining `heuristic` assumptions**;
   - Report per-rule `ruleEfficacy` (call out any low-efficacy or suspected dead rules);
   - State current practical viability honestly against the baseline (`builtin_auto` / `human_demo`), and list the top 2–3 highest-leverage next improvements or user clarifications/demos needed.
