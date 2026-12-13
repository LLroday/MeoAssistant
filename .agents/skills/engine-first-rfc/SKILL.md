---
name: engine-first-rfc
description: >-
  Structured Engine-First RFC & Dual-Hat Review workflow for MeoAssistant.
  Activate whenever a flow hits an engine limitation, when proposing or designing
  new engine APIs/nodes/vision primitives, or when auditing engine refactoring and
  decoupling.
---

# Engine-First RFC & Dual-Hat Review Procedure

Follow this exact procedure before writing engine code (`src/`, `tools/`) or building non-trivial flow workarounds.

## Step 1: Identify Which Hat You Are Wearing

- **Flow Hat (挑剔的闭源用户)**:
  - Ask **three questions** before coding:
    1. *Global Optimality Audit*: "Is my overall approach actually the optimal solution (leveraging native app/game aids like GPS solid/dashed road lines, fast travel, expansion/bulk mechanics), or am I micro-tuning a fragile workaround?"
    2. *Sampling & Modality Audit*: "What is the cleanest, highest-SNR real signal in this scenario (pixels/HSV, 360° static pointer symmetry, WASAPI process audio / frequency bands / sound templates, Win32 cursor/PointerLock state, temporal `roi_diff`, or cross-modal `fusions`)? Does the engine provide the sampling, causal probing, offline demo calibration, or multi-track actuation channel I actually need? If NOT, why not?"
    3. *Ergonomics & Reuse Audit*: "Does the engine ALREADY contain a battle-tested kernel (e.g. `RouteFollower`'s 10Hz PD + stop-before-turn alignment, `MapTracker`, `RealtimeController`, `meo.solver`) that should be extracted & shared instead of reinventing a degraded loop?"
  - If solving the problem in a flow requires >30 lines of low-level heuristics, noisy single-modality workarounds, blocking camera/movement loops, or hardcoded state glue, **STOP** — do not quietly work around it.
  - Record the gap in `docs/dev/ENGINE_GAPS.md` under **Table B (Flow-Driven Universal Primitives)** and switch to the Engine Hat.

- **Engine Hat (通用闭源平台架构师)**:
  - Never implement a feature named after, scoped to, or tuned solely for one game, one map, one third-party tool, or one keybinding.

## Step 2: Run the 5-Question Universal Platform Gate (Mandatory Before Coding)

Write out a brief 5-line check in your reasoning / RFC before editing `src/` or `tools/`:

1. **Cross-Genre Substitution**: Replace the motivating game/object/tool with 3 unrelated domains (e.g., *3D open-world RPG*, *2D card/strategy game*, *desktop productivity / racing sim*). Does the API name, data schema, and behavior remain 100% idiomatic?
2. **Layer & Responsibility Boundary**: Which layer owns this?
   - `Perception` (`visionpro`, `map-tracker`, `vision-backend`, `ocr`) — senses world/UI state; zero key presses.
   - `Policy / Controllers` (`src/engine/nav/*`, `route-follower`) — computes decisions from abstract state; zero hardcoded game keys or game-specific UI paths.
   - `Actuator` (`src/engine/locomotion.js`) — translates abstract actions (`setForward`, `steerYaw`, `ascend`, `descend`, `stopAndHover`) into game-specific inputs.
   - `Adapters / Formats` — pluggable exporters/importers; engine core emits open engine-native schemas (`meomarks`, `meoroute`, `json`, `csv`, `geojson`).
3. **Zero Game-Specific Leakage**: Verify zero forbidden game/tool/project tokens will enter `src/` or `tools/`.
4. **Closed-Source Ergonomics**: Can an external user invoke this cleanly via high-level presets / concise SDK (`meo.*`) / Blueprint node without tuning 20 raw CV magic numbers?
5. **Closed-Source Discoverability & Weak-Agent Proofing (No Dark Features)**: Can a closed-source human user and a blind, low-intelligence MCP Agent (with zero access to `src/`) discover this capability, understand its exact params/units/returns, copy a starter recipe, and get actionable `validate_flow` fix hints if they misuse it?

## Step 3: Implement, Expose & Verify Purity

1. Keep modules small, cohesive, and single-responsibility (prefer extracting into `src/engine/nav/`, `src/engine/vision/`, etc. rather than growing monolithic files).
2. **Mandatory Synchronized Exposure (Definition of Done)**: Update `src/shared/sdk-registry.js` (guides, SDK docs, `VALID_MEO_*` symbol tables, recipes), MCP tool schemas/handlers (`src/backend/tools/*`, `bin/mcp-server.js`), node property `help` descriptions (`src/shared/nodes/index.js`), and `src/shared/validation.js` anti-footgun linting in the **same change** — never ship dark features.
3. Add unit/regression tests covering at least 2 distinct simulated genres/scenarios (and extend `tests/blind-agent-e2e.test.mjs` when adding major MCP/SDK capabilities).
4. Update `docs/dev/ENGINE_GAPS.md` and `tests/architecture-debt-baseline.json` (only shrink debt, never grow).
5. **Offline Ground-Truth Gate & Single-Fix `reload_engine` Loop**: Verify new vision/heading/state-anchor logic offline on real positive+negative screenshots (`<5°` error, `0%` false positives) before live runs, and use `reload_engine` (~30ms JS hot-reload or zero-UAC `full_restart=true`) to validate each fix immediately instead of batching unverified edits.
6. **Continual Playbook Distillation**: Whenever user feedback or live debugging uncovers a directional mistake, subtle root cause, or unconsolidated engine kernel, immediately distill it into `project.knowledge`, `docs/dev/DESIGN_PRINCIPLES.md`, and/or `docs/dev/ARCHITECTURE.md`.
7. Run full `npm test` (including `tests/architecture-purity.test.mjs` and `tests/blind-agent-e2e.test.mjs`) and confirm 100% pass.
