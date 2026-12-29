using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;

internal static partial class Program
{
    /* ───────────────── GAP-53: Cursor Shape & PointerLock State Sensor ───────────────── */

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [DllImport("user32.dll")]
    private static extern bool GetCursorInfo(ref CURSORINFO pci);

    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO
    {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll")]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    private static uint _lastHumanInputTick = 0;
    private static uint _lastObservedInputTick = 0;

    private static Dictionary<string, object> LastInputInfoRpc()
    {
        var lii = new LASTINPUTINFO();
        lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref lii))
            return Ok("ok", false, "lastInputAgeMs", 999999L, "humanIdleMs", 999999L, "humanActive", false);

        uint now = unchecked((uint)Environment.TickCount);
        uint lastTick = lii.dwTime;
        uint lastAge = unchecked(now - lastTick);
        int injTick = _lastInjectedInputTick;
        long injAge = injTick != 0 ? (long)unchecked(now - (uint)injTick) : 999999L;

        if (lastTick != _lastObservedInputTick)
        {
            _lastObservedInputTick = lastTick;
            bool nearInjection = injTick != 0 && Math.Abs(unchecked((int)(lastTick - (uint)injTick))) <= 75;
            if (!nearInjection) _lastHumanInputTick = lastTick;
        }
        else if (_lastHumanInputTick == 0 && (injTick == 0 || Math.Abs(unchecked((int)(lastTick - (uint)injTick))) > 75))
        {
            _lastHumanInputTick = lastTick;
        }

        long humanIdleMs = _lastHumanInputTick == 0 ? 999999L : (long)unchecked(now - _lastHumanInputTick);
        return Ok(
            "ok", true,
            "lastInputAgeMs", (long)lastAge,
            "humanIdleMs", humanIdleMs,
            "lastInjectedAgeMs", injAge,
            "humanActive", humanIdleMs < 500
        );
    }

    private const int CURSOR_SHOWING = 0x00000001;

    private static Dictionary<string, object> CursorStateRpc(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        return CursorStateCheck(p, hwnd);
    }

    private static Dictionary<string, object> CursorStateCheck(Dictionary<string, object> p, IntPtr hwnd)
    {
        if (hwnd != IntPtr.Zero && !IsWindow(hwnd)) throw new Exception("cursor_state: 目标窗口已失效");
        var ci = new CURSORINFO();
        ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        bool okInfo = GetCursorInfo(ref ci);
        if (!okInfo) throw new Exception("cursor_state: 无法读取来源桌面光标");
        bool showing = (ci.flags & CURSOR_SHOWING) != 0;
        long hCursor = okInfo ? ci.hCursor.ToInt64() : 0L;
        string cursorHash = okInfo ? ("0x" + hCursor.ToString("X")) : "0x0";
        int sx = okInfo ? ci.ptScreenPos.X : 0;
        int sy = okInfo ? ci.ptScreenPos.Y : 0;

        bool insideClient = false;
        bool isForeground = false;
        int cx = sx, cy = sy;
        if (hwnd != IntPtr.Zero)
        {
            isForeground = (GetForegroundWindow() == hwnd);
            RECT client;
            var origin = new POINT { X = 0, Y = 0 };
            if (!GetClientRect(hwnd, out client) || !ClientToScreen(hwnd, ref origin))
                throw new Exception("cursor_state: 无法读取来源客户区");
            cx = sx - origin.X;
            cy = sy - origin.Y;
            insideClient = cx >= 0 && cy >= 0 && cx < client.Right - client.Left && cy < client.Bottom - client.Top;
        }

        // PointerLock heuristic: cursor is hidden (or clipped inside active client) while window is foreground
        bool pointerLocked = !showing && (hwnd == IntPtr.Zero || isForeground || insideClient);

        bool matched = true;
        if (p != null)
        {
            if (p.ContainsKey("expectPointerLocked") && p["expectPointerLocked"] != null)
            {
                matched = matched && (pointerLocked == GetBool(p, "expectPointerLocked", true));
            }
            if (p.ContainsKey("expectShowing") && p["expectShowing"] != null)
            {
                matched = matched && (showing == GetBool(p, "expectShowing", true));
            }
            string expHash = GetString(p, "expectHash").Trim();
            if (expHash.Length > 0)
            {
                matched = matched && string.Equals(cursorHash, expHash, StringComparison.OrdinalIgnoreCase);
            }
        }

        return Ok(
            "ok", true,
            "found", matched,
            "matched", matched,
            "showing", showing,
            "pointerLocked", pointerLocked,
            "isForeground", isForeground,
            "insideClient", insideClient,
            "cursorHandle", hCursor,
            "cursorHash", cursorHash,
            "screenX", sx,
            "screenY", sy,
            "x", cx,
            "y", cy
        );
    }

    /* ───────────────── GAP-53: Temporal ROI Frame-Diff Sensor (roi_diff) ───────────────── */

    private sealed class RoiDiffSlotState
    {
        public string Scope, Slot, Target, Mode;
        public int X, Y, W, H, Step;
        public long LastUse;
        public float[] BaselineRgb; // downsampled RGB triplets
        public int Frames;
        public long SourceSeq;
    }

    private const int MaxRoiDiffSlots = 64;
    private const long MaxRoiDiffBytes = 64L * 1024L * 1024L;
    private static long _roiDiffBytes, _roiDiffTick;
    private static readonly object RoiDiffLock = new object();
    private static readonly Dictionary<string, RoiDiffSlotState> RoiDiffSlots = new Dictionary<string, RoiDiffSlotState>(StringComparer.Ordinal);
    private static float[] _roiDiffScratchBuf = null;

    private static void ReleaseRoiDiffScratch(bool clearSlots)
    {
        lock (RoiDiffLock)
        {
            _roiDiffScratchBuf = null;
            if (clearSlots) { RoiDiffSlots.Clear(); _roiDiffBytes = 0; }
        }
    }

    private static float[] DropRoiBaseline(string key)
    {
        RoiDiffSlotState old;
        if (!RoiDiffSlots.TryGetValue(key, out old)) return null;
        RoiDiffSlots.Remove(key);
        _roiDiffBytes -= old.BaselineRgb.LongLength * sizeof(float);
        return old.BaselineRgb;
    }

    private static Dictionary<string, object> RoiDiffReset(Dictionary<string, object> p)
    {
        string slot = GetString(p, "slot").Trim(), scope = GetString(p, "roiScope");
        var keys = new List<string>();
        lock (RoiDiffLock)
        {
            foreach (var kv in RoiDiffSlots)
                if (kv.Value.Scope == scope && (slot == "" || slot == kv.Value.Slot)) keys.Add(kv.Key);
            foreach (string key in keys) DropRoiBaseline(key);
        }
        return Ok("ok", true, "slot", slot, "cleared", keys.Count);
    }

    private static Dictionary<string, object> RoiDiffData(ImageData data, Dictionary<string, object> p, int ox, int oy, string scope, string target, long sourceSeq)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        int step = Math.Max(1, Math.Min(12, GetInt(p, "step", 2)));
        string slot = GetString(p, "slot").Trim();
        if (slot.Length == 0) slot = GetString(p, "id").Trim();
        if (slot.Length == 0) slot = "default";
        string mode = GetString(p, "mode").Trim().ToLowerInvariant();
        if (mode.Length == 0) mode = "prev_frame"; // "prev_frame" | "ema"

        double emaAlpha = Math.Max(0.02, Math.Min(0.95, GetDouble(p, "emaAlpha", 0.25)));
        double pixelThreshold = Math.Max(1.0, Math.Min(255.0, GetDouble(p, "pixelThreshold", 18.0)));
        double minMeanDiff = Math.Max(0.0, GetDouble(p, "minMeanDiff", 6.0));
        double minChangedRatio = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "minChangedRatio", 0.06)));
        int warmupFrames = Math.Max(1, Math.Min(30, GetInt(p, "warmupFrames", 2)));
        bool reset = GetBool(p, "reset", false);

        int gw = Math.Max(1, (region.Width + step - 1) / step);
        int gh = Math.Max(1, (region.Height + step - 1) / step);
        if (slot.Length > 512 || scope.Length > 512 || target.Length > 2048) throw new Exception("roi_diff: identifier too long");
        string key = scope.Length + ":" + scope + slot;
        if ((long)gw * gh * 3 * sizeof(float) > MaxRoiDiffBytes)
            throw new Exception("roi_diff: baseline exceeds byte budget, reduce region or increase step");
        int sampleCount = gw * gh;
        int curLen = sampleCount * 3;

        double meanDiff = 0.0;
        double changedRatio = 0.0;
        bool spiked = false;
        int frames = 0;

        lock (RoiDiffLock)
        {
            if (_roiDiffScratchBuf == null || _roiDiffScratchBuf.Length < curLen)
                _roiDiffScratchBuf = new float[curLen];
            float[] cur = _roiDiffScratchBuf;

            int si = 0;
            for (int y = region.Y; y < region.Bottom; y += step)
            {
                int rowBase = y * data.W;
                for (int x = region.X; x < region.Right; x += step)
                {
                    int idx = (rowBase + x) * 4;
                    cur[si] = data.Bgra[idx + 2];     // R
                    cur[si + 1] = data.Bgra[idx + 1]; // G
                    cur[si + 2] = data.Bgra[idx];     // B
                    si += 3;
                }
            }

            RoiDiffSlotState st;
            if (reset || !RoiDiffSlots.TryGetValue(key, out st) ||
                st.X != region.X + ox || st.Y != region.Y + oy || st.W != region.Width || st.H != region.Height ||
                st.Step != step || st.Target != target || st.Mode != mode)
            {
                float[] buffer = DropRoiBaseline(key);
                long needed = (long)curLen * sizeof(float);
                while (RoiDiffSlots.Count >= MaxRoiDiffSlots || _roiDiffBytes + needed > MaxRoiDiffBytes)
                {
                    string oldest = null;
                    long minTick = long.MaxValue;
                    foreach (var pair in RoiDiffSlots)
                        if (pair.Value.LastUse < minTick) { oldest = pair.Key; minTick = pair.Value.LastUse; }
                    float[] evicted = DropRoiBaseline(oldest);
                    if (evicted.Length >= curLen) buffer = evicted;
                }
                if (buffer == null || buffer.Length < curLen || _roiDiffBytes + buffer.LongLength * sizeof(float) > MaxRoiDiffBytes)
                    buffer = new float[curLen];
                Buffer.BlockCopy(cur, 0, buffer, 0, curLen * sizeof(float));
                st = new RoiDiffSlotState { X = region.X + ox, Y = region.Y + oy, W = region.Width, H = region.Height,
                    Scope = scope, Slot = slot, Target = target, Step = step, Mode = mode, BaselineRgb = buffer, Frames = 1 };
                RoiDiffSlots[key] = st;
                _roiDiffBytes += buffer.LongLength * sizeof(float);
                frames = 1;
            }
            else if (sourceSeq > 0 && st.SourceSeq >= sourceSeq)
            {
                // Re-reading an existing source frame must not advance warmup or blend the EMA twice.
                frames = st.Frames;
            }
            else
            {
                double sumDiff = 0.0;
                int changedPixels = 0;
                for (int i = 0; i < curLen; i += 3)
                {
                    double d = (Math.Abs(cur[i] - st.BaselineRgb[i]) +
                                Math.Abs(cur[i + 1] - st.BaselineRgb[i + 1]) +
                                Math.Abs(cur[i + 2] - st.BaselineRgb[i + 2])) / 3.0;
                    sumDiff += d;
                    if (d >= pixelThreshold) changedPixels++;
                }
                meanDiff = sampleCount > 0 ? (sumDiff / sampleCount) : 0.0;
                changedRatio = sampleCount > 0 ? ((double)changedPixels / sampleCount) : 0.0;
                frames = st.Frames + 1;
                if (st.Frames >= warmupFrames && meanDiff >= minMeanDiff && changedRatio >= minChangedRatio)
                {
                    spiked = true;
                }

                if (mode == "ema")
                {
                    float a = (float)(spiked ? emaAlpha * 0.2 : emaAlpha);
                    for (int i = 0; i < curLen; i++)
                    {
                        st.BaselineRgb[i] = st.BaselineRgb[i] + (cur[i] - st.BaselineRgb[i]) * a;
                    }
                }
                else
                {
                    Buffer.BlockCopy(cur, 0, st.BaselineRgb, 0, curLen * sizeof(float));
                }
                st.Frames = frames;
            }
            st.SourceSeq = Math.Max(st.SourceSeq, sourceSeq);
            st.LastUse = ++_roiDiffTick;
        }

        return Ok(
            "found", spiked,
            "matched", spiked,
            "spiked", spiked,
            "meanDiff", Math.Round(meanDiff, 3),
            "changedRatio", Math.Round(changedRatio, 4),
            "frames", frames,
            "centerX", region.X + ox + region.Width / 2,
            "centerY", region.Y + oy + region.Height / 2
        );
    }

    /* ───────────────── GAP-56 Helper: Fast Grid Stats for Visual Trigger Auto-Discovery ───────────────── */

    private static Dictionary<string, object> GridStatsRpc(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        int cols = Math.Max(2, Math.Min(32, GetInt(p, "cols", 12)));
        int rows = Math.Max(2, Math.Min(24, GetInt(p, "rows", 8)));
        int step = Math.Max(1, Math.Min(8, GetInt(p, "step", 3)));

        var cells = new List<object>(cols * rows);
        double cellW = (double)data.W / cols;
        double cellH = (double)data.H / rows;

        for (int r = 0; r < rows; r++)
        {
            int y0 = (int)Math.Floor(r * cellH);
            int y1 = Math.Min(data.H, (int)Math.Floor((r + 1) * cellH));
            for (int c = 0; c < cols; c++)
            {
                int x0 = (int)Math.Floor(c * cellW);
                int x1 = Math.Min(data.W, (int)Math.Floor((c + 1) * cellW));
                double sR = 0, sG = 0, sB = 0, sS = 0, sV = 0, sLuma = 0;
                double sSinH = 0, sCosH = 0;
                int n = 0;
                for (int y = y0; y < y1; y += step)
                {
                    int rowBase = y * data.W;
                    for (int x = x0; x < x1; x += step)
                    {
                        int idx = (rowBase + x) * 4;
                        int bb = data.Bgra[idx], gg = data.Bgra[idx + 1], rr = data.Bgra[idx + 2];
                        sR += rr; sG += gg; sB += bb;
                        sLuma += 0.299 * rr + 0.587 * gg + 0.114 * bb;
                        double hh, ss, vv;
                        RgbToHsv(rr, gg, bb, false, out hh, out ss, out vv);
                        sS += ss; sV += vv;
                        if (ss >= 15.0)
                        {
                            double hRad = hh * Math.PI / 180.0;
                            sSinH += Math.Sin(hRad);
                            sCosH += Math.Cos(hRad);
                        }
                        n++;
                    }
                }
                if (n <= 0) n = 1;
                double meanH = (Math.Abs(sSinH) > 1e-6 || Math.Abs(sCosH) > 1e-6)
                    ? (Math.Atan2(sSinH, sCosH) * 180.0 / Math.PI + 360.0) % 360.0
                    : 0.0;
                cells.Add(new Dictionary<string, object>
                {
                    { "r", r }, { "c", c },
                    { "x", x0 }, { "y", y0 }, { "w", Math.Max(1, x1 - x0) }, { "h", Math.Max(1, y1 - y0) },
                    { "meanR", Math.Round(sR / n, 1) },
                    { "meanG", Math.Round(sG / n, 1) },
                    { "meanB", Math.Round(sB / n, 1) },
                    { "meanH", Math.Round(meanH, 1) },
                    { "meanS", Math.Round(sS / n, 1) },
                    { "meanV", Math.Round(sV / n, 1) },
                    { "luma", Math.Round(sLuma / n, 1) }
                });
            }
        }

        return Ok("ok", true, "width", data.W, "height", data.H, "cols", cols, "rows", rows, "cells", cells);
    }
}
