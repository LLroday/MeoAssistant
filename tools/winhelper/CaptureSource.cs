using System;
using System.Diagnostics;
using System.Collections.Generic;

internal static partial class Program
{
    // Source identity belongs to a native frame, never to a capture handle or a scan request.
    // Keep the same lifetime and eviction rules as the existing bounded bitmap store.
    private static readonly Dictionary<int, CaptureSource> CaptureSources = new Dictionary<int, CaptureSource>();

    private sealed class CaptureSource
    {
        public readonly string Requested;
        public string Effective;
        public string Reason = "";
        public string Session;
        public long Seq;
        public long RelativeTime;
        public bool Reused;
        public bool Cold;
        public bool HdrToSdr;

        public CaptureSource(string mode)
        {
            Requested = String.IsNullOrEmpty(mode) ? "auto" : mode;
            Effective = Requested;
        }

        public static CaptureSource ForStoredCapture(int id)
        {
            lock (CaptureLock)
            {
                CaptureSource original;
                if (!CaptureSources.TryGetValue(id, out original)) return new CaptureSource("stored");
                var s = (CaptureSource)original.MemberwiseClone();
                s.Reused = true;
                s.Cold = false;
                return s;
            }
        }

        public Dictionary<string, object> Describe(Dictionary<string, object> result)
        {
            result["requested_backend"] = Requested;
            result["effective_backend"] = Effective;
            result["fallback_reason"] = Reason;
            result["hdr_to_sdr"] = HdrToSdr;
            result["source_frame"] = Session == null ? null : Ok(
                "session", Session,
                "seq", Seq,
                // WGC SystemRelativeTime and Stopwatch both use the system QPC time base.
                "timestamp_ms", RelativeTime / 10000.0,
                "age_ms", Math.Round(Math.Max(0, Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency - RelativeTime / 10000.0), 3),
                "reused", Reused,
                "cold_start", Cold
            );
            return result;
        }
    }
}
