'use strict';

/**
 * Game-agnostic Locomotion Actuator Layer.
 * Decouples 3D navigation policy (RouteFollower: perception + control law)
 * from game-specific input execution (keys, mouse look, glide-pitch, combos, custom scripts).
 *
 * Built-in presets:
 *  - 'wasd_mouse'   : Ground WASD + Shift sprint + relative mouse yaw/pitch + Space jump
 *  - 'flight_3d'    : 3D free-flight WASD + mouse look + customizable ascendKey/descendKey
 *  - 'pitch_glide'  : Pitch-coupled 3D flight/glide where ascend/descend pitches camera + thrusts forward
 *  - 'keyboard_turn': Keyboard-only steering (A/D turn pulses) without mouse pointer-lock
 *
 * Any game flow can pass a preset name, a config object, or override any individual method:
 *  { setForward, steerYaw, adjustPitch, ascend, descend, reverse, strafe, jump, recenterCamera, releaseAll }
 */
function createActuator(sdk, spec = {}) {
  const isPresetStr = typeof spec === 'string';
  const cfg = isPresetStr ? { preset: spec } : ((spec && typeof spec === 'object') ? spec : {});
  const preset = String(cfg.preset || (cfg.flightMode ? 'flight_3d' : 'wasd_mouse')).trim().toLowerCase();

  const moveKey = String(cfg.moveKey ?? 'w').trim();
  const reverseKey = String(cfg.reverseKey ?? 's').trim();
  const strafeLeftKey = String(cfg.strafeLeftKey ?? 'a').trim();
  const strafeRightKey = String(cfg.strafeRightKey ?? 'd').trim();
  const sprintKey = String(cfg.sprintKey ?? '').trim();
  const jumpKey = String(cfg.jumpKey ?? 'space').trim();
  const jumpHoldMs = Math.max(20, Math.min(2000, Number(cfg.jumpHoldMs ?? 50)));
  const ascendKey = String(cfg.ascendKey ?? cfg.climbKey ?? jumpKey ?? 'space').trim();
  const descendKey = String(cfg.descendKey ?? 'ctrl').trim();
  const recenterCameraKey = String(cfg.recenterCameraKey ?? '').trim().toLowerCase();
  // Active braking / auto-cruise cancellation: for games where holding moveKey engages sticky auto-move
  // or flight mounts carry forward inertia after releasing moveKey.
  const stopBrakeKey = String(cfg.stopBrakeKey ?? '').trim();
  const stopBrakeMs = Math.max(40, Math.min(600, Math.round(Number(cfg.stopBrakeMs ?? 160))));
  const stopBrakeWaitMs = Math.max(0, Math.min(500, Math.round(Number(cfg.stopBrakeWaitMs ?? 80))));
  const stopSpeedThreshold = Math.max(0, Number(cfg.stopSpeedThreshold ?? 20));
  const readSpeedFn = typeof cfg.readSpeed === 'function' ? cfg.readSpeed : null;
  const pxPerDeg = Math.max(0.1, Number(cfg.pxPerDeg ?? 3.2));
  const turnMsPerDeg = Math.max(0.5, Number(cfg.turnMsPerDeg ?? 4.5)); // for keyboard_turn preset
  const glidePitchPx = Math.max(30, Number(cfg.glidePitchPx ?? 110)); // for pitch_glide preset

  // GAP-104: Universal metric vertical kinematics profile (converts game-agnostic `deltaZ` meters
  // into each game's native actuation: continuous flight hold, discrete multi-jump, skill combo, or pitch glide).
  const vpRaw = (cfg.verticalProfile && typeof cfg.verticalProfile === 'object') ? cfg.verticalProfile : {};
  const defaultVertMode = preset === 'pitch_glide'
    ? 'pitch_glide'
    : ((preset === 'flight_3d' || cfg.flightMode) ? 'hold' : 'multi_jump');
  const verticalProfile = {
    mode: String(vpRaw.mode || defaultVertMode).trim().toLowerCase(),
    upRateMps: Math.max(0.5, Number(vpRaw.upRateMps ?? cfg.upRateMps ?? 8.0)),
    downRateMps: Math.max(0.5, Number(vpRaw.downRateMps ?? cfg.downRateMps ?? 8.0)),
    forwardClimbGain: Math.max(0.5, Math.min(3.0, Number(vpRaw.forwardClimbGain ?? cfg.forwardClimbGain ?? 1.5))),
    descentLagMs: Math.max(0, Math.min(3000, Math.round(Number(vpRaw.descentLagMs ?? cfg.descentLagMs ?? 0)))),
    minHoldMs: Math.max(40, Math.min(1000, Math.round(Number(vpRaw.minHoldMs ?? 120)))),
    maxHoldMs: Math.max(200, Math.min(6000, Math.round(Number(vpRaw.maxHoldMs ?? 4000)))),
    // multi_jump params
    jumpHeightM: Math.max(0.5, Number(vpRaw.jumpHeightM ?? 3.5)),
    maxJumps: Math.max(1, Math.min(8, Math.round(Number(vpRaw.maxJumps ?? 3)))),
    jumpTapMs: Math.max(20, Math.min(400, Math.round(Number(vpRaw.jumpTapMs ?? jumpHoldMs)))),
    jumpIntervalMs: Math.max(80, Math.min(1200, Math.round(Number(vpRaw.jumpIntervalMs ?? 260)))),
    descendMode: String(vpRaw.descendMode || 'none').trim().toLowerCase(),
    // skill_combo params
    heightPerCycleM: Math.max(0.5, Number(vpRaw.heightPerCycleM ?? 10.0)),
    maxCycles: Math.max(1, Math.min(8, Math.round(Number(vpRaw.maxCycles ?? 4)))),
    climbSteps: Array.isArray(vpRaw.climbSteps) ? vpRaw.climbSteps : [],
    descendSteps: Array.isArray(vpRaw.descendSteps) ? vpRaw.descendSteps : [],
  };

  let moving = false;
  let sprinting = false;

  const base = {
    preset,
    verticalProfile,
    isMoving: () => moving,
    isSprinting: () => sprinting,

    async readSpeed() {
      if (!readSpeedFn) return null;
      try {
        const v = await readSpeedFn();
        const n = Number(v);
        return (v !== null && v !== undefined && Number.isFinite(n)) ? n : null;
      } catch {
        return null;
      }
    },

    async setForward(wantMove, wantSprint = false, opts = {}) {
      const wasMoving = moving;
      const forceStop = Boolean(opts && opts.forceStop);
      const verifyStop = Boolean(opts && opts.verifyStop);
      if (moveKey) {
        if (wantMove && !moving) {
          await sdk.key(moveKey, 'down');
          moving = true;
        } else if (!wantMove && (moving || forceStop)) {
          await sdk.key(moveKey, 'up');
          moving = false;
        }
      } else {
        moving = Boolean(wantMove);
      }
      if (sprintKey) {
        if (wantSprint && wantMove && !sprinting) {
          await sdk.key(sprintKey, 'down');
          sprinting = true;
        } else if ((!wantSprint || !wantMove) && (sprinting || forceStop)) {
          await sdk.key(sprintKey, 'up');
          sprinting = false;
        }
      }
      // Active brake when stopping: cancels hold-W auto-move / auto-cruise & kills glide momentum!
      if (!wantMove && (wasMoving || forceStop) && stopBrakeKey) {
        await sdk.key(stopBrakeKey, 'press', stopBrakeMs);
        if (stopBrakeWaitMs > 0) await sdk.sleep(stopBrakeWaitMs / 1000);
        let speedAfter = null;
        if (verifyStop && readSpeedFn) {
          speedAfter = await base.readSpeed();
          if (speedAfter !== null && speedAfter > stopSpeedThreshold) {
            // Sticky auto-move still active -> tap moveKey to toggle off + apply firm secondary brake
            if (moveKey) await sdk.key(moveKey, 'press', 45);
            await sdk.key(stopBrakeKey, 'press', Math.min(420, stopBrakeMs + 80));
            if (stopBrakeWaitMs > 0) await sdk.sleep(stopBrakeWaitMs / 1000);
            speedAfter = await base.readSpeed();
          }
        }
        return { stopped: true, braked: true, speedAfter };
      }
      return { stopped: !wantMove, braked: false, speedAfter: null };
    },

    async stopAndHover(opts = {}) {
      return base.setForward(false, false, { forceStop: true, verifyStop: true, ...opts });
    },

    async steerYaw(deltaDeg, opts = {}) {
      if (preset === 'keyboard_turn') {
        const ad = Math.abs(Number(deltaDeg) || 0);
        if (ad < 3) return { turnedDeg: 0, dxPx: 0 };
        const turnKey = deltaDeg > 0 ? strafeRightKey : strafeLeftKey;
        if (!turnKey) return { turnedDeg: 0, dxPx: 0 };
        const holdMs = Math.max(25, Math.min(450, Math.round(ad * turnMsPerDeg)));
        await sdk.key(turnKey, 'press', holdMs);
        return { turnedDeg: (deltaDeg > 0 ? 1 : -1) * (holdMs / turnMsPerDeg), dxPx: 0 };
      }
      const dxPx = opts.dxPx !== undefined
        ? Math.round(Number(opts.dxPx) || 0)
        : Math.round((Number(deltaDeg) || 0) * pxPerDeg);
      if (Math.abs(dxPx) < 1) return { turnedDeg: 0, dxPx: 0 };
      const duration = Math.max(0, Number(opts.durationSec ?? 0.02));
      const steps = Math.max(1, Math.round(Number(opts.steps ?? (Math.abs(dxPx) > 30 ? 4 : 1))));
      await sdk.moveRelative(dxPx, 0, { duration, steps });
      return { turnedDeg: dxPx / pxPerDeg, dxPx };
    },

    async adjustPitch(dyPx, opts = {}) {
      const rdy = Math.round(Number(dyPx) || 0);
      if (!rdy || preset === 'keyboard_turn') return { dyPx: 0 };
      const duration = Math.max(0, Number(opts.durationSec ?? 0.06));
      const steps = Math.max(1, Math.round(Number(opts.steps ?? 4)));
      await sdk.moveRelative(0, rdy, { duration, steps });
      return { dyPx: rdy };
    },

    async ascend({ durationMs = 800, pitchUpDy = 0 } = {}) {
      const ms = Math.max(40, Math.min(4000, Math.round(Number(durationMs) || 800)));
      if (preset === 'pitch_glide') {
        await sdk.moveRelative(0, -glidePitchPx, { duration: 0.06, steps: 4 });
        const wasMoving = moving;
        await base.setForward(true, false);
        await sdk.sleep(ms / 1000);
        await sdk.moveRelative(0, glidePitchPx, { duration: 0.06, steps: 4 });
        if (!wasMoving) await base.setForward(false, false);
        return { ok: true, durationMs: ms, mode: 'pitch_glide' };
      }
      if (pitchUpDy) {
        await base.adjustPitch(pitchUpDy, { durationSec: 0.06, steps: 4 });
      }
      if (ascendKey) {
        await sdk.key(ascendKey, 'press', ms);
      } else {
        await sdk.sleep(ms / 1000);
      }
      return { ok: true, durationMs: ms, key: ascendKey };
    },

    async descend({ durationMs = 700 } = {}) {
      const ms = Math.max(40, Math.min(4000, Math.round(Number(durationMs) || 700)));
      if (preset === 'pitch_glide') {
        await sdk.moveRelative(0, glidePitchPx, { duration: 0.06, steps: 4 });
        const wasMoving = moving;
        await base.setForward(true, false);
        await sdk.sleep(ms / 1000);
        await sdk.moveRelative(0, -glidePitchPx, { duration: 0.06, steps: 4 });
        if (!wasMoving) await base.setForward(false, false);
        return { ok: true, durationMs: ms, mode: 'pitch_glide' };
      }
      if (descendKey) {
        await sdk.key(descendKey, 'press', ms);
      } else {
        await sdk.sleep(ms / 1000);
      }
      return { ok: true, durationMs: ms, key: descendKey };
    },

    async reverse({ durationMs = 500 } = {}) {
      const ms = Math.max(40, Math.min(2500, Math.round(Number(durationMs) || 500)));
      if (!reverseKey) {
        await sdk.sleep(ms / 1000);
        return { ok: false, durationMs: ms };
      }
      await sdk.key(reverseKey, 'down');
      try {
        await sdk.sleep(ms / 1000);
      } finally {
        await sdk.key(reverseKey, 'up');
      }
      return { ok: true, durationMs: ms, key: reverseKey };
    },

    async strafe({ dir = 1, durationMs = 450 } = {}) {
      const ms = Math.max(40, Math.min(2000, Math.round(Number(durationMs) || 450)));
      const k = dir >= 0 ? strafeRightKey : strafeLeftKey;
      if (!k) {
        await sdk.sleep(ms / 1000);
        return { ok: false, durationMs: ms };
      }
      await sdk.key(k, 'down');
      try {
        await sdk.sleep(ms / 1000);
      } finally {
        await sdk.key(k, 'up');
      }
      return { ok: true, durationMs: ms, key: k };
    },

    async jump({ durationMs = jumpHoldMs } = {}) {
      const ms = Math.max(20, Math.min(1500, Math.round(Number(durationMs) || jumpHoldMs)));
      if (jumpKey) await sdk.key(jumpKey, 'press', ms);
      return { ok: Boolean(jumpKey), durationMs: ms, key: jumpKey };
    },

    /**
     * GAP-104: Execute a game-agnostic physical vertical displacement (`deltaMeters`: +climb / -descend)
     * according to this actuator's declarative `verticalProfile` (`hold` | `multi_jump` | `skill_combo` | `pitch_glide`).
     */
    async changeAltitude(deltaMeters, opts = {}) {
      const dz = Number(deltaMeters);
      if (!Number.isFinite(dz) || Math.abs(dz) < 0.25) {
        return { ok: true, mode: verticalProfile.mode, deltaMeters: 0, skipped: true };
      }
      const o = (opts && typeof opts === 'object') ? opts : {};
      const isMovingNow = o.moving !== undefined ? Boolean(o.moving) : moving;
      const mode = verticalProfile.mode;

      if (mode === 'multi_jump') {
        if (dz > 0) {
          const jumps = Math.max(1, Math.min(verticalProfile.maxJumps, Math.ceil(dz / verticalProfile.jumpHeightM)));
          for (let i = 0; i < jumps; i += 1) {
            await actuator.jump({ durationMs: verticalProfile.jumpTapMs });
            if (i + 1 < jumps) await sdk.sleep(verticalProfile.jumpIntervalMs / 1000);
          }
          return { ok: true, mode: 'multi_jump', deltaMeters: dz, jumps };
        }
        if (verticalProfile.descendMode === 'descend_key' && descendKey) {
          const ms = Math.max(verticalProfile.minHoldMs, Math.min(verticalProfile.maxHoldMs, Math.round((Math.abs(dz) / verticalProfile.downRateMps) * 1000)));
          await actuator.descend({ durationMs: ms, reason: o.reason || 'delta_z' });
          return { ok: true, mode: 'multi_jump', deltaMeters: dz, durationMs: ms };
        }
        return { ok: true, mode: 'multi_jump', deltaMeters: dz, skipped: true };
      }

      if (mode === 'skill_combo') {
        const steps = dz > 0 ? verticalProfile.climbSteps : verticalProfile.descendSteps;
        if (!steps.length) {
          return { ok: false, mode: 'skill_combo', deltaMeters: dz, reason: 'no_steps_configured' };
        }
        const cycles = Math.max(1, Math.min(verticalProfile.maxCycles, Math.ceil(Math.abs(dz) / verticalProfile.heightPerCycleM)));
        for (let c = 0; c < cycles; c += 1) {
          for (const st of steps) {
            if (!st || typeof st !== 'object') continue;
            if (st.key) {
              await sdk.key(String(st.key), 'press', Math.max(20, Math.round(Number(st.holdMs ?? 55))));
            }
            if (Number(st.waitMs) > 0) {
              await sdk.sleep(Number(st.waitMs) / 1000);
            }
          }
        }
        return { ok: true, mode: 'skill_combo', deltaMeters: dz, cycles };
      }

      // Default: 'hold' or 'pitch_glide' continuous vertical kinematics
      if (dz > 0) {
        const effRate = verticalProfile.upRateMps * (isMovingNow ? verticalProfile.forwardClimbGain : 1.0);
        const ms = Math.max(verticalProfile.minHoldMs, Math.min(verticalProfile.maxHoldMs, Math.round((dz / effRate) * 1000)));
        await actuator.ascend({ durationMs: ms, reason: o.reason || 'delta_z' });
        return { ok: true, mode, deltaMeters: dz, durationMs: ms };
      }
      const rawMs = Math.round((Math.abs(dz) / verticalProfile.downRateMps) * 1000) + verticalProfile.descentLagMs;
      const ms = Math.max(verticalProfile.minHoldMs, Math.min(verticalProfile.maxHoldMs, rawMs));
      await actuator.descend({ durationMs: ms, reason: o.reason || 'delta_z' });
      return { ok: true, mode, deltaMeters: dz, durationMs: ms };
    },

    async recenterCamera() {
      if (!recenterCameraKey) return false;
      if (recenterCameraKey === 'middle' || recenterCameraKey === 'mouse_middle') {
        if (typeof sdk.click === 'function') {
          await sdk.click(null, null, { button: 'middle', hold: 0.04 });
          return true;
        }
        return false;
      }
      await sdk.key(recenterCameraKey, 'press', 45);
      return true;
    },

    async releaseAll() {
      await base.setForward(false, false, { forceStop: true, verifyStop: false });
    },
  };

  // Allow caller to override ANY individual actuation method (e.g., custom ascend/descend/steerYaw/readSpeed)
  // while inheriting the rest of the preset cleanly!
  const methods = [
    'setForward', 'stopAndHover', 'readSpeed', 'steerYaw', 'adjustPitch', 'ascend', 'descend',
    'changeAltitude', 'reverse', 'strafe', 'jump', 'recenterCamera', 'releaseAll',
  ];
  const actuator = { ...base };
  for (const m of methods) {
    if (typeof cfg[m] === 'function') {
      actuator[m] = cfg[m];
    }
  }
  return actuator;
}

module.exports = {
  createActuator,
};
