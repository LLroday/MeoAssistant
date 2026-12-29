'use strict';

// Only source provenance crosses the diagnostic boundary. Never forward image
// bytes, window metadata or a handle to a short-lived native capture.
function captureSource(value) {
  if (!value?.requested_backend) return {};
  return {
    requested_backend: value.requested_backend,
    effective_backend: value.effective_backend,
    fallback_reason: value.fallback_reason || '',
    hdr_to_sdr: value.hdr_to_sdr === true,
    source_frame: value.source_frame ? { ...value.source_frame } : null,
  };
}

function cachedCapture(cap, elapsedMs) {
  if (!cap?.source_frame) return cap;
  const source_frame = { ...cap.source_frame, reused: true, cold_start: false,
    age_ms: cap.source_frame.age_ms + Math.max(0, elapsedMs) };
  // A long script TTL must never bypass the native frame age limit.
  return source_frame.age_ms <= 1000 ? { ...cap, source_frame } : null;
}

function sameCaptureSource(a, b) {
  return a?.effective_backend === b?.effective_backend && Boolean(a?.hdr_to_sdr) === Boolean(b?.hdr_to_sdr) &&
    a?.source_frame?.session === b?.source_frame?.session;
}

function nextObservation(previous, current) {
  if (!sameCaptureSource(previous, current)) return false;
  const frame = current?.source_frame;
  if (!frame) return true;
  return !frame.reused && frame.seq > previous.source_frame.seq &&
    frame.timestamp_ms > previous.source_frame.timestamp_ms;
}

// Passive last-observation snapshot. An idle health poll never starts a device
// or refreshes the clock. A failed scan rule is not a capture degradation.
function observeCapture(requested, result, error) {
  if (!requested) return null;
  const failure = String(error || '');
  if (failure && !/WGC|截图|截取|捕获|图像采集|窗口尺寸无效|目标窗口已失效/.test(failure)) return null;
  const source = captureSource(result);
  if (!source.requested_backend && !failure && !/^wgc/.test(requested)) return null;
  return {
    observed_at_ms: Date.now(),
    requested_backend: requested,
    effective_backend: failure ? 'unavailable' : 'unknown',
    fallback_reason: failure || '采集来源未确认，请更新本机助手',
    source_frame: null,
    ...source,
  };
}

function needsPixels(sensor) {
  const kind = String(sensor?.when?.kind || sensor?.kind || '').toLowerCase();
  return !['cursor_state', 'expr', 'always'].includes(kind) && !kind.startsWith('audio_');
}

module.exports = { captureSource, cachedCapture, sameCaptureSource, nextObservation, observeCapture, needsPixels };
