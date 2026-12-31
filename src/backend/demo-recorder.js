'use strict';

/**
 * GAP-52: Universal Demonstration & High-FPS Event Clip Recorder + Offline Sensor Evaluator.
 *
 * Strictly generic — zero game-specific knowledge, keys, or assumptions.
 * 1. Records real human gameplay/operation sessions: timestamped frames via fast_screen (DXGI/DIB)
 *    + live key/mouse event timeline via winhelper get_key_states, automatically indexing
 *    pre / at / post keyframes around every human input event.
 * 2. Replays saved clips offline through native winhelper Scan() (bar_fill / radial_fill /
 *    hsv_ratio / hsv_blobs / flash_spike) and computes exact frame-level & event-level
 *    Precision, Recall, F1, false-positive timestamps, and missed-event diagnostics.
 */

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');
const { assertCheckResults } = require('../shared/scan-contract');
const { buildScanChecks } = require('../engine/scan-utils');
const { randomUUID } = require('node:crypto');
const { createDemoLabels, classifyFrame } = require('./demo-labels');
const { PRACTICE_ID, practiceDemo, practicePng, practiceAnalysis } = require('./demo-practice');

const DEFAULT_TRACK_KEYS = [
  'mouse_left', 'mouse_right', 'shift', 'space',
  'q', 'e', 'r', 'f', 'v', '1', '2', '3', '4',
  'w', 'a', 's', 'd',
];

function safeDemoId(raw) {
  const s = String(raw || '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(s)) return '';
  return s;
}

function nearestFrameIdx(frames, targetMs) {
  if (!Array.isArray(frames) || frames.length === 0) return -1;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t_ms < targetMs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(frames[lo - 1].t_ms - targetMs) < Math.abs(frames[lo].t_ms - targetMs)) {
    return lo - 1;
  }
  return lo;
}

function createDemoRecorder({ dataDir, winhelper, broadcast = null } = {}) {
  const demosRoot = path.join(path.resolve(dataDir || '.'), 'demos');
  fs.mkdirSync(demosRoot, { recursive: true });

  let active = null;
  let starting = null;
  let stopping = null;
  let lastError = '';

  function demoDirOf(demoId) {
    const clean = safeDemoId(demoId);
    if (!clean) return '';
    const full = path.resolve(demosRoot, clean);
    if (!full.startsWith(path.resolve(demosRoot) + path.sep)) return '';
    return full;
  }

  function buildStatus() {
    if (!active) {
      return {
        recording: false,
        error: lastError,
        starting: Boolean(starting),
        stopping: Boolean(stopping),
        demo_id: '',
        name: '',
        project: '',
        window_title: '',
        frames_count: 0,
        events_count: 0,
        elapsed_ms: 0,
        audio_enabled: false,
        audio_mode: '',
        audio_sample_rate: 0,
      };
    }
    return {
      recording: true,
      demo_id: active.id,
      name: active.name,
      project: active.project,
      window_title: active.windowTitle,
      fps: active.fps,
      frames_count: active.frames.length,
      events_count: active.events.length,
      elapsed_ms: Date.now() - active.startedAtMs,
      max_duration_sec: active.maxDurationSec,
      audio_enabled: active.audioEnabled,
      audio_mode: active.audioMode,
      audio_sample_rate: active.audioSampleRate,
      warning: active.warning,
      dropped_frames: active.dropped,
    };
  }

  function emitStatus() {
    if (typeof broadcast === 'function') {
      try { broadcast({ type: 'demo_recorder_status', status: buildStatus() }); } catch { /* ignore */ }
    }
  }

  async function start(opts = {}) {
    if (active || starting || stopping) throw new Error('示教录帧正在启动、录制或保存，请先完成本次录制');
    lastError = '';
    starting = begin(opts);
    try { return await starting; } finally { starting = null; }
  }

  async function begin(opts) {
    if (!winhelper) throw new Error('winhelper 未初始化');

    const title = String(opts.window_title || opts.windowTitle || '').trim();
    let win = null;
    if (title) {
      win = await winhelper.call('find_window', { title }, 8000);
    } else {
      const listRes = await winhelper.call('list_windows', {}, 8000);
      const wins = Array.isArray(listRes) ? listRes : (Array.isArray(listRes?.windows) ? listRes.windows : []);
      const notSelf = (w) => w && w.hwnd && w.title && !/妙妙助手|Meo Assistant/i.test(String(w.title));
      win = wins.find((w) => notSelf(w) && w.foreground === true) || null;
    }
    if (!win || !win.hwnd) {
      throw new Error(title ? `未找到目标窗口「${title}」` : '未找到前台目标，请选择录制窗口，或在目标窗口置前时按录制热键');
    }

    const id = newId('demo_');
    const name = String(opts.name || `${win.title || 'session'}_${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}`).trim();
    const project = String(opts.project || 'global').trim() || 'global';
    const fps = Math.max(4, Math.min(30, Number(opts.fps ?? 12)));
    const maxDurationSec = Math.max(5, Math.min(300, Number(opts.max_duration_sec ?? opts.maxDurationSec ?? 90)));
    const preMs = Math.max(50, Math.min(2000, Number(opts.pre_ms ?? opts.preMs ?? 300)));
    const postMs = Math.max(50, Math.min(2000, Number(opts.post_ms ?? opts.postMs ?? 300)));
    const captureMode = String(opts.capture_mode || opts.captureMode || 'fast_screen').trim().toLowerCase();
    const quality = Math.max(55, Math.min(98, Math.round(Number(opts.quality ?? 88))));
    if (![fps, maxDurationSec, preMs, postMs, quality].every(Number.isFinite)) throw new Error('示教帧率、时长与画质必须为有效数值');
    if (!['fast_screen', 'fast', 'dxgi', 'screen', 'auto', 'background', 'printwindow', 'bitblt'].includes(captureMode)) {
      throw new Error('未知的示教 capture_mode ' + captureMode);
    }
    const recordAudio = opts.record_audio !== false && opts.recordAudio !== false;
    const audioModeReq = String(opts.audio_mode || opts.audioMode || 'auto').trim().toLowerCase();
    const trackKeys = Array.isArray(opts.track_keys) && opts.track_keys.length
      ? opts.track_keys.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean)
      : [...DEFAULT_TRACK_KEYS];

    const dir = path.join(demosRoot, id);
    const framesDir = path.join(dir, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });

    let audioEnabled = false;
    let audioMode = '';
    let audioSampleRate = 0;
    if (recordAudio) {
      const aRes = await winhelper.call('audio_start', {
        hwnd: Number(win.hwnd),
        mode: audioModeReq,
        recordBuffer: true,
      }, 6000).catch(() => null);
      if (aRes && aRes.ok) {
        audioEnabled = true;
        audioMode = String(aRes.mode || '');
        audioSampleRate = Number(aRes.sampleRate || 16000);
      }
    }

    const cw = Number(win.client_width || 0);
    const ch = Number(win.client_height || 0);

    active = {
      id,
      name,
      project,
      hwnd: Number(win.hwnd),
      windowTitle: String(win.title || title),
      referenceWidth: cw,
      referenceHeight: ch,
      fps,
      maxDurationSec,
      preMs,
      postMs,
      captureMode,
      quality,
      audioEnabled,
      audioMode,
      audioSampleRate,
      warning: recordAudio && !audioEnabled ? '音轨启动失败，本次仅录制画面和按键' : '',
      dropped: 0,
      trackKeys,
      dir,
      framesDir,
      startedAt: nowIso(),
      startedAtMs: Date.now(),
      frames: [],
      events: [],
      keyDownSince: new Map(),
      prevStates: {},
      pollingKeys: false,
      pollingFrame: false,
      stopping: false,
      keyTimer: null,
      frameTimer: null,
      autoStopTimer: null,
      hudTimer: null,
      zeroFrameTimer: null,
    };

    // High-frequency key/mouse transition listener (25Hz)
    active.keyTimer = setInterval(async () => {
      const s = active;
      if (s?.id !== id || s.stopping || s.pollingKeys) return;
      s.pollingKeys = true;
      try {
        const res = await winhelper.call('get_key_states', { keys: s.trackKeys }, 1500);
        if (s.closed) return;
        const st = res?.states || {};
        const now = Date.now();
        const tMs = now - s.startedAtMs;
        // Read coordinates in the same client coordinate space as capture_client.
        // A missing or locked cursor is never guessed from a later frame.
        const down = s.trackKeys.some(k => st[k] && !s.prevStates[k]);
        const cursor = down ? await winhelper.call('cursor_state', { hwnd: s.hwnd }, 1500).catch(() => null) : null;
        if (s.closed) return;
        for (const k of s.trackKeys) {
          const isDown = Boolean(st[k]);
          const wasDown = Boolean(s.prevStates[k]);
          if (isDown && !wasDown) {
            if (cursor?.isForeground !== true) {
              s.warning = '目标不在前台或光标状态不可用，已忽略该次操作';
              s.prevStates[k] = true;
              continue;
            }
            const ev = {
              idx: s.events.length,
              key: k,
              t_ms: tMs,
              hold_ms: 0,
              _downAt: now,
            };
            if (k.startsWith('mouse_') && cursor.insideClient && cursor.showing && !cursor.pointerLocked
                && Number.isInteger(cursor.x) && Number.isInteger(cursor.y)) {
              ev.point = { x: cursor.x, y: cursor.y };
            }
            s.events.push(ev);
            s.keyDownSince.set(k, ev);
          } else if (!isDown && wasDown) {
            const ev = s.keyDownSince.get(k);
            if (ev) {
              ev.hold_ms = Math.max(10, now - ev._downAt);
              s.keyDownSince.delete(k);
            }
          }
          s.prevStates[k] = isDown;
        }
      } catch (e) { s.warning = '按键采样不完整 ' + e.message; } finally {
        if (s) s.pollingKeys = false;
      }
    }, 40);
    active.keyTimer.unref?.();

    // High-FPS frame capture loop
    const frameIntervalMs = Math.max(33, Math.round(1000 / fps));
    active.frameTimer = setInterval(async () => {
      const s = active;
      if (s?.id !== id || s.stopping || s.pollingFrame) return;
      s.pollingFrame = true;
      let capId = 0;
      try {
        const tMs = Date.now() - s.startedAtMs;
        const cap = await winhelper.call('capture_client', { hwnd: s.hwnd, mode: s.captureMode }, 4000);
        if (cap && cap.captureId) {
          capId = Number(cap.captureId);
          if (s.closed) return;
          // auto may fall back to screen capture when PrintWindow returns a blank image.
          if (['fast_screen', 'fast', 'dxgi', 'screen', 'auto'].includes(s.captureMode) && cap.foreground !== true) {
            throw new Error('无法确认目标在前台，已暂停画面采样，请将目标窗口置前');
          }
          if (!s.referenceWidth || !s.referenceHeight) {
            s.referenceWidth = Number(cap.width);
            s.referenceHeight = Number(cap.height);
          }
          if (cap.width !== s.referenceWidth || cap.height !== s.referenceHeight) {
            throw new Error('客户区尺寸变化，已忽略不一致的画面');
          }
          const enc = await winhelper.call('encode', {
            captureId: capId,
            format: 'jpeg',
            maxWidth: 0,
            quality: s.quality,
          }, 5000);
          const b64 = enc?.png || enc?.jpeg || enc?.image || '';
          if (s.closed) return;
          if (b64) {
            const idx = s.frames.length;
            const fileName = `f_${String(idx).padStart(4, '0')}.jpg`;
            fs.writeFileSync(path.join(s.framesDir, fileName), Buffer.from(b64, 'base64'));
            s.frames.push({ idx, t_ms: tMs, file: `frames/${fileName}` });
          } else throw new Error('未返回有效画面');
        } else throw new Error('截图失败');
      } catch (e) {
        s.dropped++;
        s.warning = e.message;
      } finally {
        if (capId > 0) {
          await winhelper.call('release_capture', { captureId: capId }, 2000)
            .catch(e => { s.warning = '录制画面释放失败 ' + e.message; });
        }
        if (s) s.pollingFrame = false;
      }
    }, frameIntervalMs);
    active.frameTimer.unref?.();

    active.hudTimer = setInterval(() => {
      const s = active;
      if (s?.id !== id || s.stopping) return;
      const sec = Math.round((Date.now() - s.startedAtMs) / 1000);
      void winhelper.call('hud_update', {
        title: `🔴 示教录帧中 · ${s.name}`,
        text: `${sec}s / ${s.maxDurationSec}s · ${s.frames.length} 帧 · ${s.events.length} 次操作`,
        accent: '#ef4444',
        ttlMs: 1800,
      }, 1500).catch(() => {});
      emitStatus();
    }, 900);
    active.hudTimer.unref?.();

    active.autoStopTimer = setTimeout(() => {
      if (active?.id === id) void stop().catch(() => {});
    }, maxDurationSec * 1000);
    active.autoStopTimer.unref?.();

    // GAP-59 Fail-Loud zero-frame watchdog: never silently record 0 frames for minutes!
    active.zeroFrameTimer = setTimeout(() => {
      if (active && active.id === id && !active.stopping && active.frames.length === 0) {
        const msg = `示教录帧 Fail-Loud 告警：启动 2.5s 后仍采集到 0 帧（window="${active.windowTitle}"），已自动中止，请检查窗口捕获模式或编码通道`;
        if (typeof broadcast === 'function') {
          try { broadcast({ type: 'demo_recorder_error', demo_id: id, error: msg }); } catch { /* ignore */ }
        }
        void stop().catch(() => {});
      }
    }, 2500);
    active.zeroFrameTimer.unref?.();

    emitStatus();
    return { ok: true, status: buildStatus() };
  }

  let hudHidePromise = null;

  async function stop({ awaitHudHide = false } = {}) {
    if (starting) await starting;
    if (stopping) {
      try { return await stopping; } finally {
        if (awaitHudHide && hudHidePromise) {
          await Promise.race([hudHidePromise, new Promise((r) => setTimeout(r, 350))]);
        }
      }
    }
    if (!active) return { ok: true, recording: false, message: '当前没有进行中的示教录帧会话' };
    stopping = finalize();
    try { return await stopping; }
    catch (e) { lastError = e.message; throw e; }
    finally {
      stopping = null;
      if (typeof winhelper.isRunning !== 'function' || winhelper.isRunning()) {
        const p = winhelper.call('hud_hide', {}, 1500).catch(() => {});
        hudHidePromise = p.finally(() => { if (hudHidePromise === p) hudHidePromise = null; });
        if (awaitHudHide) {
          await Promise.race([hudHidePromise, new Promise((r) => setTimeout(r, 350))]);
        }
      }
      emitStatus();
    }
  }

  async function finalize() {
    const s = active;
    s.stopping = true;
    active = null;
    if (s.keyTimer) clearInterval(s.keyTimer);
    if (s.frameTimer) clearInterval(s.frameTimer);
    if (s.hudTimer) clearInterval(s.hudTimer);
    if (s.autoStopTimer) clearTimeout(s.autoStopTimer);
    if (s.zeroFrameTimer) clearTimeout(s.zeroFrameTimer);

    // Wait briefly for in-flight frame encode to settle
    for (let i = 0; i < 15 && (s.pollingFrame || s.pollingKeys); i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }

    s.closed = true;
    if (s.pollingFrame || s.pollingKeys) s.warning = '录制结束时仍有未完成采样，已排除超时数据';
    const finishedMs = Date.now();
    // Finalize any keys still held at stop time
    for (const ev of s.keyDownSince.values()) {
      ev.hold_ms = Math.max(10, finishedMs - ev._downAt);
      ev.incomplete = true;
    }
    s.keyDownSince.clear();

    let audioFile = '';
    let audioDurationMs = 0;
    if (s.audioEnabled) {
      const wavAbs = path.join(s.dir, 'audio.wav');
      const aStop = await winhelper.call('audio_stop', { saveWavPath: s.frames.length ? wavAbs : '' }, 6000).catch(() => null);
      if (aStop && aStop.wavPath && fs.existsSync(wavAbs)) {
        audioFile = 'audio.wav';
        audioDurationMs = Number(aStop.durationMs || 0);
      } else s.warning = '音轨未保存，仅可评估画面';
    }
    if (!s.frames.length) throw new Error('示教录制为 0 帧，未保存。' + (s.warning || '请检查目标窗口与录制模式'));

    // Link each event to its nearest pre / at / post keyframes
    const cleanEvents = s.events.map((ev) => {
      const preIdx = nearestFrameIdx(s.frames, Math.max(0, ev.t_ms - s.preMs));
      const atIdx = nearestFrameIdx(s.frames, ev.t_ms);
      const postIdx = nearestFrameIdx(s.frames, ev.t_ms + s.postMs);
      return {
        idx: ev.idx,
        key: ev.key,
        t_ms: ev.t_ms,
        hold_ms: ev.hold_ms || 0,
        ...(ev.point && { point: ev.point }),
        ...(ev.incomplete && { incomplete: true }),
        pre_frame: preIdx >= 0 ? preIdx : null,
        at_frame: atIdx >= 0 ? atIdx : null,
        post_frame: postIdx >= 0 ? postIdx : null,
      };
    });

    const keySummary = {};
    for (const ev of cleanEvents) {
      keySummary[ev.key] = (keySummary[ev.key] || 0) + 1;
    }

    const manifest = {
      schema_version: 1,
      id: s.id,
      name: s.name,
      project: s.project,
      window_title: s.windowTitle,
      reference_width: s.referenceWidth,
      reference_height: s.referenceHeight,
      fps: s.fps,
      pre_ms: s.preMs,
      post_ms: s.postMs,
      capture_mode: s.captureMode,
      audio_file: audioFile,
      audio_mode: s.audioMode || '',
      audio_sample_rate: s.audioSampleRate || 0,
      audio_duration_ms: audioDurationMs,
      started_at: s.startedAt,
      finished_at: nowIso(),
      duration_ms: finishedMs - s.startedAtMs,
      dropped_frames: s.dropped,
      warning: s.warning,
      measured_fps: Math.round(10000 * s.frames.length / Math.max(1, finishedMs - s.startedAtMs)) / 10,
      track_keys: s.trackKeys,
      frames_count: s.frames.length,
      events_count: cleanEvents.length,
      key_summary: keySummary,
      frames: s.frames,
      events: cleanEvents,
    };

    fs.writeFileSync(path.join(s.dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return {
      ok: true,
      demo: {
        id: manifest.id,
        name: manifest.name,
        project: manifest.project,
        window_title: manifest.window_title,
        reference_width: manifest.reference_width,
        reference_height: manifest.reference_height,
        duration_ms: manifest.duration_ms,
        warning: manifest.warning,
        frames_count: manifest.frames_count,
        events_count: manifest.events_count,
        audio_file: manifest.audio_file || '',
        audio_mode: manifest.audio_mode || '',
        key_summary: manifest.key_summary,
        events: manifest.events.slice(0, 60),
      },
    };
  }

  function listDemos({ project = '' } = {}) {
    const filterProj = String(project || '').trim();
    if (!fs.existsSync(demosRoot)) return [];
    const entries = fs.readdirSync(demosRoot, { withFileTypes: true });
    const out = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const mf = path.join(demosRoot, ent.name, 'manifest.json');
      if (!fs.existsSync(mf)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
        if (filterProj && m.project !== filterProj) continue;
        out.push({
          id: m.id,
          name: m.name,
          project: m.project,
          window_title: m.window_title,
          reference_width: m.reference_width,
          reference_height: m.reference_height,
          duration_ms: m.duration_ms,
          frames_count: m.frames_count || (m.frames || []).length,
          events_count: m.events_count || (m.events || []).length,
          key_summary: m.key_summary || {},
          started_at: m.started_at,
          finished_at: m.finished_at,
        });
      } catch { /* skip corrupt */ }
    }
    out.sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
    return out;
  }

  function loadManifest(demoId) {
    if (demoId === PRACTICE_ID) return { dir: null, manifest: practiceDemo() };
    const dir = demoDirOf(demoId);
    if (!dir) return null;
    const mf = path.join(dir, 'manifest.json');
    if (!fs.existsSync(mf)) return null;
    try {
      return { dir, manifest: JSON.parse(fs.readFileSync(mf, 'utf8')) };
    } catch {
      return null;
    }
  }

  function frameFile(dir, file) {
    if (!dir || !file) return '';
    const fp = path.resolve(dir, file);
    if (!fp.startsWith(dir + path.sep) || !/\.(?:jpg|jpeg|png)$/i.test(fp)) throw new Error('无效的示教画面路径');
    return fs.existsSync(fp) ? fp : '';
  }

  function getDemo(demoId, opts = {}) {
    const loaded = loadManifest(demoId);
    if (!loaded) return null;
    const { dir, manifest } = loaded;
    const includeEventFrames = Boolean(opts.include_event_frames || opts.includeEventFrames);
    const maxFrames = Math.max(1, Math.min(24, Number(opts.max_frames ?? 12)));
    let eventKeyframes = undefined;
    const image = idx => {
      const frame = manifest.frames?.find(f => f.idx === idx);
      if (!frame) return null;
      if (demoId === PRACTICE_ID) return { frame_idx: idx, t_ms: frame.t_ms, mime: 'image/png', image_base64: practicePng(idx) };
      const fp = frameFile(dir, frame.file);
      if (!fp) return null;
      return {
        frame_idx: idx, t_ms: frame.t_ms,
        mime: path.extname(fp).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg',
        image_base64: fs.readFileSync(fp).toString('base64'),
      };
    };
    let samples;
    if (opts.frame_indices !== undefined) {
      if (!Array.isArray(opts.frame_indices) || opts.frame_indices.length > maxFrames || !opts.frame_indices.every(Number.isSafeInteger)) {
        throw new Error('frame_indices 需要整数帧索引数组，最多 ' + maxFrames + ' 帧');
      }
      samples = opts.frame_indices.map(idx => image(idx) || { frame_idx: idx, error: '画面缺失或索引无效' });
    }

    if (includeEventFrames) {
      const wantedEventIdxs = Array.isArray(opts.event_indices) && opts.event_indices.length
        ? opts.event_indices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
        : (manifest.events || []).slice(0, Math.floor(maxFrames / 3) || 1).map((e) => e.idx);
      eventKeyframes = [];
      let loadedCount = samples?.length || 0;
      for (const eIdx of wantedEventIdxs) {
        const ev = (manifest.events || []).find((e) => e.idx === eIdx);
        if (!ev) continue;
        const bundle = { event: ev, frames: {} };
        for (const role of ['pre_frame', 'at_frame', 'post_frame']) {
          if (loadedCount >= maxFrames) break;
          const fIdx = ev[role];
          const sample = image(fIdx);
          if (!sample) continue;
          bundle.frames[role] = sample;
          loadedCount += 1;
        }
        eventKeyframes.push(bundle);
        if (loadedCount >= maxFrames) break;
      }
    }

    return {
      ...manifest,
      ...(samples && { sample_frames: samples }),
      ...(eventKeyframes ? { event_keyframes: eventKeyframes } : {}),
    };
  }

  function deleteDemo(demoId) {
    if (demoId === PRACTICE_ID) throw new Error('合成练习样本无需删除');
    if (active && active.id === demoId) {
      throw new Error('不能删除正在录制中的示教片段，请先停止录制');
    }
    const dir = demoDirOf(demoId);
    if (!dir || !fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  /**
   * Offline Sensor Calibration & Precision/Recall Evaluator.
   * Replays recorded frames through native winhelper Scan() and evaluates every candidate
   * sensor against human input event timestamps (positive_keys) or computes trigger stats.
   */
  async function evaluateSensors(demoId, opts = {}) {
    if (!winhelper) throw new Error('winhelper 未初始化');
    const loaded = loadManifest(demoId);
    if (!loaded) return { ok: false, error: `找不到示教录帧片段: ${demoId}` };
    const { dir, manifest } = loaded;

    const rawSensors = Array.isArray(opts.sensors) ? opts.sensors : [];
    if (!rawSensors.length) return { ok: false, error: '缺少 sensors 传感器数组' };
    const sensors = rawSensors.map((s, i) => ({ ...(s || {}), id: String(s?.id || `sensor_${i + 1}`) }));
    const unsupported = sensors.find(s => s.enabled === false || ![
      'bar_fill', 'radial_fill', 'hsv_ratio', 'hsv_blobs', 'pixels', 'color_ratio', 'find_color',
      'flash_spike', 'roi_diff', 'audio_rms_spike', 'audio_band_energy',
    ].includes(s.kind) || s.when);
    if (unsupported) return { ok: false, error: '离线示教不支持该传感器 ' + unsupported.id + ' ' + unsupported.kind };
    const { nativeChecks } = await buildScanChecks({}, sensors, { requireId: true });

    const frames = Array.isArray(manifest.frames) ? manifest.frames : [];
    if (!frames.length) return { ok: false, error: '示教片段中没有任何画面帧' };

    const stride = Math.max(1, Math.min(20, Math.round(Number(opts.stride ?? 1))));
    const includePosFrames = opts.include_positive_frames !== false;
    const normKeys = (arr) => (Array.isArray(arr) ? arr.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean) : []);
    const globalPositiveKeys = normKeys(opts.positive_keys);
    const preWindowMs = Math.max(0, Math.min(3000, Number(opts.pre_window_ms ?? 450)));
    const postWindowMs = Math.max(0, Math.min(2000, Number(opts.post_window_ms ?? 150)));
    const allEvents = Array.isArray(manifest.events) ? manifest.events : [];

    // Resolve per-sensor & per-fusion positive_keys (falling back to global positive_keys)
    const sensorKeyMap = new Map();
    const allTrackedKeySet = new Set(globalPositiveKeys);
    for (const s of sensors) {
      const ks = s.positive_keys ? normKeys(s.positive_keys) : globalPositiveKeys;
      sensorKeyMap.set(s.id, ks);
      for (const k of ks) allTrackedKeySet.add(k);
    }

    // Never clear another consumer's temporal baseline when starting a replay.
    const visualSensors = [];
    const audioSensors = [];
    const flashSlots = [];
    for (const s of nativeChecks) {
      const k = String(s.kind || '').toLowerCase();
      if (k === 'flash_spike') {
        s.slot = randomUUID();
        flashSlots.push(s.slot);
        visualSensors.push(s);
      } else if (k === 'audio_rms_spike' || k === 'audio_band_energy') {
        audioSensors.push(s);
      } else {
        visualSensors.push(s);
      }
    }

    const fusionSpecs = (Array.isArray(opts.fusions) ? opts.fusions : [])
      .filter((f) => f && f.id && Array.isArray(f.sensors) && f.sensors.length > 0)
      .map((f) => {
        const ks = f.positive_keys ? normKeys(f.positive_keys) : globalPositiveKeys;
        for (const k of ks) allTrackedKeySet.add(k);
        return {
          id: String(f.id),
          sensors: f.sensors.map((x) => String(x)),
          mode: String(f.mode || 'coincide').trim().toLowerCase(),
          windowMs: Math.max(20, Math.min(10000, Number(f.windowMs ?? 250))),
          minCount: Math.max(1, Math.min(f.sensors.length, Math.floor(Number(f.minCount ?? f.sensors.length)))),
          positiveKeys: ks,
        };
      });
    const seenIds = new Set(sensors.map(s => s.id));
    if (opts.fusions && opts.fusions.length !== fusionSpecs.length) throw new Error('融合规则需要 id 和 sensors');
    for (const f of fusionSpecs) {
      if (seenIds.has(f.id) || ['__proto__', 'constructor', 'prototype'].includes(f.id)
        || !['all', 'any', 'sequence', 'coincide'].includes(f.mode)
        || new Set(f.sensors).size !== f.sensors.length || f.sensors.some(id => !sensorKeyMap.has(id))) {
        throw new Error('无效或重复的融合规则 ' + f.id);
      }
      seenIds.add(f.id);
    }

    const labels = createDemoLabels(opts.frame_labels === undefined ? [] : opts.frame_labels, frames, seenIds);
    // Build selected frame list: strided background, manual labels and optional event windows.
    const trackedEvents = allTrackedKeySet.size > 0
      ? allEvents.filter((e) => allTrackedKeySet.has(String(e.key || '').toLowerCase()))
      : [];
    const selectedFrames = [];
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i];
      const onStride = (i % stride) === 0;
      const inAnyPos = includePosFrames && trackedEvents.length > 0
        && trackedEvents.some((ev) => f.t_ms >= ev.t_ms - preWindowMs && f.t_ms <= ev.t_ms + postWindowMs);
      if (onStride || inAnyPos || labels.marked.has(f.idx)) selectedFrames.push(f);
    }

    // Pre-analyze saved audio.wav at selected frame timestamps when audio sensors are present
    const audioTimelineByFrame = new Map();
    const audioEmaState = new Map();
    const wavPath = dir ? path.join(dir, manifest.audio_file || 'audio.wav') : '';
    const audioWindow = s => Math.min(1000, Math.max(s.kind === 'audio_band_energy' ? 25 : 20,
      Number(s.windowMs ?? (s.kind === 'audio_band_energy' ? 80 : 60))));
    for (const windowMs of new Set(audioSensors.map(audioWindow))) {
      if (!fs.existsSync(wavPath)) return { ok: false, error: '示教缺少音轨，无法评测音频规则', evaluated_frames: 0 };
      const tsArr = selectedFrames.map((f) => f.t_ms);
      const aRes = await winhelper.call('audio_analyze_wav', {
        wavPath,
        timestampsMs: tsArr,
        windowMs,
      }, 15000);
      if (!Array.isArray(aRes?.frames) || aRes.frames.length !== tsArr.length) {
        return { ok: false, error: '音频分析返回帧数与请求不一致', evaluated_frames: 0 };
      }
      {
        const edges = Array.isArray(aRes.bandEdgesHz) ? aRes.bandEdgesHz : [60, 250, 500, 1000, 2000, 4000, 6000, 10000, 16000];
        for (let k = 0; k < Math.min(selectedFrames.length, aRes.frames.length); k += 1) {
          const frame = aRes.frames[k];
          if (!frame || !Number.isFinite(frame.rms) || tsArr[k] > (aRes.durationMs ?? Infinity)
            || (frame.t_ms != null && Math.abs(frame.t_ms - tsArr[k]) > 1)) {
            return { ok: false, error: '音轨未覆盖画面或时间戳错位，帧 ' + selectedFrames[k].idx, evaluated_frames: 0 };
          }
          audioTimelineByFrame.set(windowMs + ':' + selectedFrames[k].idx, { frame, edges });
        }
      }
    }

    function evalOfflineAudioSensor(s, fIdx) {
      const entry = audioTimelineByFrame.get(audioWindow(s) + ':' + fIdx);
      if (!entry) throw new Error('音轨未覆盖画面帧 ' + fIdx);
      const af = entry.frame;
      const k = String(s.kind || '').toLowerCase();
      const emaAlpha = Math.max(0.01, Math.min(0.8, Number(s.emaAlpha ?? 0.15)));
      const warmup = Math.min(40, Math.max(1, Number(s.warmupFrames ?? 4)));
      let st = audioEmaState.get(s.id);
      if (k === 'audio_rms_spike') {
        const rms = Number(af.rms || 0);
        const minRms = Number(s.minRms ?? 0.04);
        const minDelta = Number(s.minDelta ?? 0.02);
        const minSpike = Number(s.minSpikeRatio ?? 2.0);
        if (!st) {
          st = { baseline: rms, frames: 1 };
          audioEmaState.set(s.id, st);
          return { matched: false, ratio: rms, rms };
        }
        const delta = rms - st.baseline;
        const spike = rms / Math.max(0.002, st.baseline);
        const matched = st.frames >= warmup && rms >= minRms && delta >= minDelta && spike >= minSpike;
        st.baseline += (rms - st.baseline) * (matched ? emaAlpha * 0.15 : emaAlpha);
        st.frames += 1;
        return { matched, ratio: rms, rms, delta, spikeRatio: spike };
      }
      // audio_band_energy
      const fMin = Number(s.freqMinHz ?? 2000);
      const fMax = Number(s.freqMaxHz ?? 7500);
      const edges = entry.edges;
      let bandEnergy = 0;
      const bArr = af.bandsEnergy || [];
      if (bArr.length !== edges.length - 1 || !bArr.every(Number.isFinite) || !Number.isFinite(af.totalEnergy)) {
        throw new Error('音频分带结果不完整，帧 ' + fIdx);
      }
      for (let b = 0; b < bArr.length && b + 1 < edges.length; b += 1) {
        if (edges[b + 1] > fMin && edges[b] < fMax) bandEnergy += Number(bArr[b] || 0);
      }
      const totalEnergy = Math.max(1e-12, Number(af.totalEnergy || 0));
      const bandRatio = bandEnergy / totalEnergy;
      const minBandEnergy = Number(s.minBandEnergy ?? 1e-5);
      const minBandRatio = Number(s.minBandRatio ?? 0.12);
      const minSpike = Number(s.minSpikeRatio ?? 2.0);
      if (!st) {
        st = { baseline: bandEnergy, frames: 1 };
        audioEmaState.set(s.id, st);
        return { matched: false, ratio: bandRatio, bandEnergy };
      }
      const spike = bandEnergy / Math.max(1e-7, st.baseline);
      const matched = st.frames >= warmup && bandEnergy >= minBandEnergy && bandRatio >= minBandRatio && spike >= minSpike;
      st.baseline += (bandEnergy - st.baseline) * (matched ? emaAlpha * 0.15 : emaAlpha);
      st.frames += 1;
      return { matched, ratio: bandRatio, bandEnergy, spikeRatio: spike };
    }

    const perSensor = {};
    const makeStat = (id, kind, pKeys) => ({
      id,
      kind,
      positiveKeys: pKeys,
      posEvents: pKeys.length ? allEvents.filter((e) => pKeys.includes(String(e.key || '').toLowerCase())) : [],
      evaluatedFrames: 0,
      matchedFrames: 0,
      tp: 0,
      fp: 0,
      tn: 0,
      fn: 0,
      matchedEventSet: new Set(),
      scoredEvents: new Set(),
      unknownFrames: 0,
      manualFrames: 0,
      manualFalsePositives: 0,
      falsePositives: [],
      valueMin: Infinity,
      valueMax: -Infinity,
      valueSum: 0,
      valueCount: 0,
      posValMin: Infinity,
      posValMax: -Infinity,
      posValSum: 0,
      posValCount: 0,
      negValMin: Infinity,
      negValMax: -Infinity,
      negValSum: 0,
      negValCount: 0,
    });
    for (const s of sensors) perSensor[s.id] = makeStat(s.id, String(s.kind || ''), sensorKeyMap.get(s.id) || []);
    const perFusion = {};
    for (const fus of fusionSpecs) perFusion[fus.id] = makeStat(fus.id, `fusion:${fus.mode}`, fus.positiveKeys || []);
    const sensorLastActiveAt = new Map();

    let evaluatedCount = 0;
    const invalidFrames = [];
    const invalid = (frame, reason) => invalidFrames.push({ frame_idx: frame.idx, t_ms: frame.t_ms, reason });
    const eventChecks = Array.isArray(opts.eventChecks) ? opts.eventChecks : [];
    const targets = eventChecks.map(({ id, event_idx }) => {
      const ev = allEvents.find(e => e.idx === event_idx);
      if (!ev || !sensorKeyMap.has(id)) throw new Error('缺少目标事件或规则');
      const release = ev.t_ms + Number(ev.hold_ms || 0);
      const next = allEvents.find(e => e.t_ms > ev.t_ms);
      return { id, event_idx, at: ev.t_ms, release, next_at: next?.t_ms ?? null, post: ev.post_frame, before_match: false, after_match: null };
    });
    const scanScope = require('../engine/scan-scope').createScanScope(winhelper);
    try {
      for (const f of selectedFrames) {
        const fp = frameFile(dir, f.file);
        if (demoId !== PRACTICE_ID && !fp) { invalid(f, '缺少画面帧'); continue; }

        let capId = 0;
        try {
          let results = {};
          if (visualSensors.length > 0) {
            const imp = await winhelper.call('import_capture', demoId === PRACTICE_ID ? { data: practicePng(f.idx) } : { filePath: fp }, 8000);
            capId = Number(imp?.captureId || 0);
            if (!capId) { invalid(f, '截图导入失败'); continue; }
            if ((imp.width && manifest.reference_width && imp.width !== manifest.reference_width)
                || (imp.height && manifest.reference_height && imp.height !== manifest.reference_height)) {
              invalid(f, '画面尺寸与参考系不一致'); continue;
            }
            const scanRes = await winhelper.call('scan', scanScope.stamp({ captureId: capId, checks: visualSensors, ephemeral: true }), 8000);
            if (scanRes?.ok === false) throw new Error(scanRes.error || '逐帧检测失败');
            assertCheckResults(visualSensors, scanRes?.results);
            results = { ...(scanRes?.results || {}) };
          }
          for (const as of audioSensors) {
            results[as.id] = evalOfflineAudioSensor(as, f.idx);
          }
          evaluatedCount += 1;
          for (const t of targets) {
            const matched = Boolean(results[t.id].matched ?? results[t.id].found);
            const label = labels.read(t.id, f.idx);
            if (label === 'unknown') continue;
            if (label !== 'negative' && f.t_ms >= t.at - preWindowMs && f.t_ms <= t.at && matched) t.before_match = true;
            if (label !== 'positive' && t.post === f.idx && f.t_ms > t.release && (t.next_at === null || f.t_ms < t.next_at)) t.after_match = matched;
          }

          for (const s of sensors) {
            const st = perSensor[s.id];
            const r = results[s.id] || {};
            const matched = Boolean(r.matched ?? r.found ?? r.spiked);
            if (matched) sensorLastActiveAt.set(s.id, f.t_ms);
            st.evaluatedFrames += 1;
            if (matched) st.matchedFrames += 1;

            const v = Number(r.fillRatio ?? r.ratio ?? r.delta ?? r.meanDiff);
            if (Number.isFinite(v)) {
              if (v < st.valueMin) st.valueMin = v;
              if (v > st.valueMax) st.valueMax = v;
              st.valueSum += v;
              st.valueCount += 1;
            }

            classifyFrame(st, f, matched, labels, preWindowMs, postWindowMs, v);
          }

          // Evaluate cross-modal temporal fusions on this frame
          for (const fus of fusionSpecs) {
            const st = perFusion[fus.id];
            const times = [];
            let allNow = true;
            let anyNow = false;
            for (const sid of fus.sensors) {
              const lat = sensorLastActiveAt.get(sid);
              if (lat !== undefined && (f.t_ms - lat) <= fus.windowMs) times.push(lat);
              const curOn = Boolean(results[sid]?.matched ?? results[sid]?.found ?? results[sid]?.spiked);
              if (curOn) anyNow = true;
              else allNow = false;
            }
            let matched = false;
            if (fus.mode === 'all') matched = allNow;
            else if (fus.mode === 'any') matched = times.length >= 1;
            else if (fus.mode === 'sequence') {
              matched = anyNow && times.length === fus.sensors.length && times.every((t, idx) => idx === 0 || t >= times[idx - 1]) && (times[times.length - 1] - times[0]) <= fus.windowMs;
            } else {
              matched = anyNow && times.length >= fus.minCount;
            }
            st.evaluatedFrames += 1;
            if (matched) st.matchedFrames += 1;
            classifyFrame(st, f, matched, labels, preWindowMs, postWindowMs);
          }
        } finally {
          if (capId > 0) {
            await winhelper.call('release_capture', { captureId: capId }, 3000);
          }
        }
      }
    } finally {
      await Promise.all([scanScope.reset(), ...flashSlots.map(slot => winhelper.call('flash_spike_reset', { slot }, 3000))]);
    }

    const formatReportItem = (st) => {
      const triggerRate = st.evaluatedFrames > 0 ? Math.round((st.matchedFrames / st.evaluatedFrames) * 1000) / 1000 : 0;
      const out = {
        id: st.id,
        kind: st.kind,
        evaluated_frames: st.evaluatedFrames,
        matched_frames: st.matchedFrames,
        trigger_rate: triggerRate,
        value_stats: st.valueCount > 0 ? {
          min: Math.round(st.valueMin * 1000) / 1000,
          avg: Math.round((st.valueSum / st.valueCount) * 1000) / 1000,
          max: Math.round(st.valueMax * 1000) / 1000,
        } : null,
      };
      if (st.positiveKeys.length > 0 || labels.enabled(st.id)) {
        const precision = (st.tp + st.fp) > 0 ? Math.round((st.tp / (st.tp + st.fp)) * 1000) / 1000 : 0;
        const recall = (st.tp + st.fn) > 0 ? Math.round((st.tp / (st.tp + st.fn)) * 1000) / 1000 : 0;
        const f1 = (precision + recall) > 0 ? Math.round(((2 * precision * recall) / (precision + recall)) * 1000) / 1000 : 0;
        const eventRecall = st.scoredEvents.size > 0
          ? Math.round((st.matchedEventSet.size / st.scoredEvents.size) * 1000) / 1000
          : null;
        const missedEvents = st.posEvents
          .filter((ev) => st.scoredEvents.has(ev.idx) && !st.matchedEventSet.has(ev.idx))
          .slice(0, 8)
          .map((ev) => ({ idx: ev.idx, key: ev.key, t_ms: ev.t_ms }));
        out.positive_keys = st.positiveKeys;
        if (st.posValCount > 0) {
          out.pos_value_stats = {
            min: Math.round(st.posValMin * 1000) / 1000,
            avg: Math.round((st.posValSum / st.posValCount) * 1000) / 1000,
            max: Math.round(st.posValMax * 1000) / 1000,
          };
        }
        if (st.negValCount > 0) {
          out.neg_value_stats = {
            min: Math.round(st.negValMin * 1000) / 1000,
            avg: Math.round((st.negValSum / st.negValCount) * 1000) / 1000,
            max: Math.round(st.negValMax * 1000) / 1000,
          };
        }
        out.classification = {
          tp: st.tp,
          fp: st.fp,
          tn: st.tn,
          fn: st.fn,
          precision,
          recall,
          f1,
          positive_events: st.scoredEvents.size,
          unscored_events: st.posEvents.length - st.scoredEvents.size,
          scored_frames: st.tp + st.fp + st.tn + st.fn,
          unknown_frames: st.unknownFrames,
          manual_frames: st.manualFrames,
          manual_false_positives: st.manualFalsePositives,
          matched_events: st.matchedEventSet.size,
          event_recall: eventRecall,
          sample_false_positives: st.falsePositives,
          sample_missed_events: missedEvents,
        };
      }
      return out;
    };

    const report = Object.values(perSensor).map(formatReportItem);
    const fusionReport = Object.values(perFusion).map(formatReportItem);

    return {
      ok: evaluatedCount > 0 && !invalidFrames.length,
      requested_frames: selectedFrames.length,
      invalid_frames: invalidFrames.length,
      invalid_samples: invalidFrames.slice(0, 8),
      ...(!evaluatedCount || invalidFrames.length ? { error: '示教画面不完整，缺失或无效帧 ' + invalidFrames.length } : {}),
      ...(targets.length ? { event_checks: targets } : {}),
      ...(audioSensors.some(s => s.kind === 'audio_band_energy') ? {
        audio_note: '离线分带按覆盖频段累计，边界不重合时仅供估算，需实机复核。',
      } : {}),
      demo_id: manifest.id,
      demo_name: manifest.name,
      reference_width: manifest.reference_width,
      reference_height: manifest.reference_height,
      evaluated_frames: evaluatedCount,
      stride,
      positive_keys: globalPositiveKeys,
      positive_events_count: trackedEvents.length,
      window_ms: { pre: preWindowMs, post: postWindowMs },
      sensors: report,
      ...(fusionReport.length ? { fusions: fusionReport } : {}),
    };
  }

  /**
   * GAP-56: Automatic Visual & Audio Trigger Discovery (Reverse Causal Attribution).
   * Compares pre-window frames right before human presses of `target_key` against background
   * negative frames to discover Top-K visually distinctive ROI grid cells & audio frequency bands.
   */
  async function analyzeDemoTriggers(demoId, opts = {}) {
    if (!winhelper) throw new Error('winhelper 未初始化');
    const loaded = loadManifest(demoId);
    if (!loaded) return { ok: false, error: `找不到示教录帧片段: ${demoId}` };
    const { dir, manifest } = loaded;

    const targetKey = String(opts.target_key || opts.key || '').trim().toLowerCase();
    if (demoId === PRACTICE_ID) return targetKey === 'space' ? practiceAnalysis() : { ok: false, error: '练习仅含模拟 space 事件' };
    if (!targetKey) return { ok: false, error: '缺少 target_key（要反向归因分析的人类按键，如 "shift"）' };

    const preWindowMs = Math.max(50, Math.min(2500, Number(opts.pre_window_ms ?? 350)));
    const postWindowMs = Math.max(0, Math.min(1000, Number(opts.post_window_ms ?? 60)));
    const cols = Math.max(4, Math.min(24, Math.round(Number(opts.cols ?? 12))));
    const rows = Math.max(3, Math.min(16, Math.round(Number(opts.rows ?? 8))));
    const topK = Math.max(1, Math.min(15, Math.round(Number(opts.top_k ?? 5))));
    const stride = Math.max(1, Math.min(10, Math.round(Number(opts.stride ?? 1))));

    const events = (manifest.events || []).filter((e) => String(e.key || '').toLowerCase() === targetKey);
    if (!events.length) {
      return { ok: false, error: `示教片段 ${demoId} 中没有找到按键「${targetKey}」的记录（已有按键：${Object.keys(manifest.key_summary || {}).join(', ')}）` };
    }

    const frames = Array.isArray(manifest.frames) ? manifest.frames : [];
    const wavPath = manifest.audio_file ? path.join(dir, manifest.audio_file) : path.join(dir, 'audio.wav');
    const hasWav = fs.existsSync(wavPath);
    const effectiveFrames = frames.length > 0
      ? frames
      : (hasWav && Number(manifest.duration_ms) > 0
        ? Array.from({ length: Math.min(2400, Math.floor(Number(manifest.duration_ms) / 100)) }, (_, idx) => ({ idx, t_ms: idx * 100, file: '' }))
        : []);
    const maxNegFrames = Math.max(20, Math.min(2000, Math.round(Number(opts.max_neg_frames ?? 180))));
    const posFrames = [];
    const negFramesStrict = [];
    const negFramesAll = [];
    const guardMargin = Math.max(preWindowMs + 60, postWindowMs + 60);
    // Never stride posFrames so rare events (e.g. 3-4 parries/ultras) keep 100% of their pre-window frames!
    for (let i = 0; i < effectiveFrames.length; i += 1) {
      const f = effectiveFrames[i];
      const inPos = events.some((ev) => f.t_ms >= ev.t_ms - preWindowMs && f.t_ms <= ev.t_ms + postWindowMs);
      if (inPos) {
        posFrames.push(f);
      } else if ((i % stride) === 0) {
        negFramesAll.push(f);
        const nearAny = events.some((ev) => Math.abs(f.t_ms - ev.t_ms) <= guardMargin);
        if (!nearAny) negFramesStrict.push(f);
      }
    }
    const rawNegFrames = negFramesStrict.length >= 2 ? negFramesStrict : negFramesAll;
    let negFrames = rawNegFrames;
    if (rawNegFrames.length > maxNegFrames) {
      const step = rawNegFrames.length / maxNegFrames;
      negFrames = [];
      for (let k = 0; k < maxNegFrames; k += 1) negFrames.push(rawNegFrames[Math.floor(k * step)]);
    }
    if (!posFrames.length || !negFrames.length) {
      return { ok: false, error: `正负样本帧不足（正样本 ${posFrames.length} 帧，负样本 ${negFrames.length} 帧）` };
    }

    // 1. Visual Grid Discovery via native grid_stats (only when image frames are present)
    const totalCells = cols * rows;
    const cellMeta = new Array(totalCells).fill(null);
    const posStats = Array.from({ length: totalCells }, () => ({ n: 0, sR: 0, sG: 0, sB: 0, sS: 0, sV: 0, sV2: 0, sSinH: 0, sCosH: 0 }));
    const negStats = Array.from({ length: totalCells }, () => ({ n: 0, sR: 0, sG: 0, sB: 0, sS: 0, sV: 0, sV2: 0 }));

    async function accumFrames(frameList, statsArr, trackHue) {
      for (const f of frameList) {
        if (!f.file) continue;
        const fp = frameFile(dir, f.file);
        if (!fp) throw new Error('示教分析缺少画面帧 ' + f.idx);
        let capId = 0;
        try {
          const imp = await winhelper.call('import_capture', { filePath: fp }, 8000);
          capId = Number(imp?.captureId || 0);
          if (!capId) continue;
          const gs = await winhelper.call('grid_stats', { captureId: capId, cols, rows, step: 3 }, 8000);
          const cells = gs?.cells || [];
          for (let ci = 0; ci < Math.min(totalCells, cells.length); ci += 1) {
            const c = cells[ci];
            if (!cellMeta[ci]) cellMeta[ci] = { r: c.r, c: c.c, x: c.x, y: c.y, w: c.w, h: c.h };
            const st = statsArr[ci];
            st.n += 1;
            st.sR += Number(c.meanR || 0);
            st.sG += Number(c.meanG || 0);
            st.sB += Number(c.meanB || 0);
            st.sS += Number(c.meanS || 0);
            const v = Number(c.meanV || 0);
            st.sV += v;
            st.sV2 += v * v;
            if (trackHue && Number(c.meanS || 0) >= 12) {
              const rad = Number(c.meanH || 0) * Math.PI / 180;
              st.sSinH += Math.sin(rad);
              st.sCosH += Math.cos(rad);
            }
          }
        } finally {
          if (capId > 0) await winhelper.call('release_capture', { captureId: capId }, 3000);
        }
      }
    }

    await accumFrames(posFrames, posStats, true);
    await accumFrames(negFrames, negStats, false);

    const visualCandidates = [];
    for (let ci = 0; ci < totalCells; ci += 1) {
      const m = cellMeta[ci];
      const p = posStats[ci];
      const n = negStats[ci];
      if (!m || !p.n || !n.n) continue;
      const pR = p.sR / p.n, pG = p.sG / p.n, pB = p.sB / p.n, pS = p.sS / p.n, pV = p.sV / p.n;
      const nR = n.sR / n.n, nG = n.sG / n.n, nB = n.sB / n.n, nS = n.sS / n.n, nV = n.sV / n.n;
      const negVarV = Math.max(0, (n.sV2 / n.n) - (nV * nV));
      const negStdV = Math.max(3.0, Math.sqrt(negVarV));
      const rgbDist = Math.sqrt((pR - nR) ** 2 + (pG - nG) ** 2 + (pB - nB) ** 2);
      const deltaV = pV - nV;
      const deltaS = pS - nS;
      const zV = Math.abs(deltaV) / negStdV;
      const score = Math.round((rgbDist * 0.4 + Math.abs(deltaV) * 1.1 + Math.abs(deltaS) * 0.6 + zV * 6.0) * 100) / 100;
      const meanH = (Math.abs(p.sSinH) > 1e-6 || Math.abs(p.sCosH) > 1e-6)
        ? Math.round(((Math.atan2(p.sSinH, p.sCosH) * 180 / Math.PI) + 360) % 360)
        : 0;
      const regStr = `${m.x},${m.y},${m.w},${m.h}`;
      visualCandidates.push({
        cell: `${m.r},${m.c}`,
        region: regStr,
        score,
        rgb_dist: Math.round(rgbDist * 10) / 10,
        delta_v: Math.round(deltaV * 10) / 10,
        delta_s: Math.round(deltaS * 10) / 10,
        z_score_v: Math.round(zV * 100) / 100,
        pos_hsv: { h: meanH, s: Math.round(pS), v: Math.round(pV) },
        neg_hsv: { s: Math.round(nS), v: Math.round(nV) },
        suggested_sensor: pS >= 25
          ? {
            id: `auto_vis_${targetKey}_${m.r}_${m.c}`,
            kind: 'hsv_ratio',
            region: regStr,
            hMin: (meanH - 18 + 360) % 360,
            hMax: (meanH + 18) % 360,
            sMin: Math.max(15, Math.round(pS * 0.65)),
            vMin: Math.max(20, Math.round(pV * 0.7)),
            minRatio: 0.15,
          }
          : {
            id: `auto_diff_${targetKey}_${m.r}_${m.c}`,
            kind: 'roi_diff',
            region: regStr,
            minMeanDiff: Math.max(6, Math.round(rgbDist * 0.35)),
            minChangedRatio: 0.08,
          },
      });
    }
    visualCandidates.sort((a, b) => b.score - a.score);

    // 2. Audio Frequency-Band Auto-Discovery (if audio.wav exists)
    const audioCandidates = [];
    if (hasWav) {
      const allTs = [...posFrames.map((f) => f.t_ms), ...negFrames.map((f) => f.t_ms)];
      const aRes = await winhelper.call('audio_analyze_wav', {
        wavPath,
        timestampsMs: allTs,
        windowMs: 80,
      }, 15000).catch(() => null);
      if (aRes && Array.isArray(aRes.frames) && aRes.frames.length >= posFrames.length + negFrames.length) {
        const edges = Array.isArray(aRes.bandEdgesHz) ? aRes.bandEdgesHz : [60, 250, 500, 1000, 2000, 4000, 6000, 10000, 16000];
        const posA = aRes.frames.slice(0, posFrames.length);
        const negA = aRes.frames.slice(posFrames.length, posFrames.length + negFrames.length);
        for (let b = 0; b < 8 && b + 1 < edges.length; b += 1) {
          const pVals = posA.map((x) => Number(x.bandsDb?.[b] ?? -120));
          const nVals = negA.map((x) => Number(x.bandsDb?.[b] ?? -120));
          const pMean = pVals.reduce((a, v) => a + v, 0) / Math.max(1, pVals.length);
          const nMean = nVals.reduce((a, v) => a + v, 0) / Math.max(1, nVals.length);
          const nVar = nVals.reduce((a, v) => a + (v - nMean) ** 2, 0) / Math.max(1, nVals.length);
          const nStd = Math.max(2.0, Math.sqrt(nVar));
          const boostDb = pMean - nMean;
          const z = boostDb / nStd;
          audioCandidates.push({
            band_index: b,
            freq_min_hz: edges[b],
            freq_max_hz: edges[b + 1],
            pos_mean_db: Math.round(pMean * 10) / 10,
            neg_mean_db: Math.round(nMean * 10) / 10,
            boost_db: Math.round(boostDb * 10) / 10,
            z_score: Math.round(z * 100) / 100,
            suggested_sensor: {
              id: `auto_aud_${targetKey}_${edges[b]}_${edges[b + 1]}`,
              kind: 'audio_band_energy',
              freqMinHz: edges[b],
              freqMaxHz: edges[b + 1],
              minBandRatio: 0.12,
              minSpikeRatio: Math.max(1.6, Math.round(Math.pow(10, Math.max(0.2, boostDb / 20)) * 10) / 10),
            },
          });
        }
        audioCandidates.sort((a, b) => b.boost_db - a.boost_db);
      }
    }

    return {
      ok: true,
      demo_id: manifest.id,
      target_key: targetKey,
      target_events_count: events.length,
      positive_frames: posFrames.length,
      negative_frames: negFrames.length,
      grid: { cols, rows },
      top_visual_regions: visualCandidates.slice(0, topK),
      top_audio_bands: audioCandidates.slice(0, topK),
      has_audio: audioCandidates.length > 0,
    };
  }

  async function shutdown() {
    if (active || starting || stopping) {
      try { await stop({ awaitHudHide: true }); } catch { /* ignore */ }
    }
    if (hudHidePromise) {
      await Promise.race([hudHidePromise, new Promise((r) => setTimeout(r, 350))]);
    }
  }

  return {
    start,
    stop,
    shutdown,
    status: buildStatus,
    listDemos,
    getDemo,
    deleteDemo,
    evaluateSensors,
    analyzeDemoTriggers,
    demosRoot,
  };
}

module.exports = {
  createDemoRecorder,
  DEFAULT_TRACK_KEYS,
};
