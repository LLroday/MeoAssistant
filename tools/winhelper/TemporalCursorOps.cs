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

    private const int CURSOR_SHOWING = 0x00000001;

    private static Dictionary<string, object> CursorStateRpc(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        return CursorStateCheck(p, hwnd);
    }

    private static Dictionary<string, object> CursorStateCheck(Dictionary<string, object> p, IntPtr hwnd)
    {
        var ci = new CURSORINFO();
        ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        bool okInfo = GetCursorInfo(ref ci);
        bool showing = okInfo && ((ci.flags & CURSOR_SHOWING) != 0);
        long hCursor = okInfo ? ci.hCursor.ToInt64() : 0L;
        string cursorHash = okInfo ? ("0x" + hCursor.ToString("X")) : "0x0";
        int sx = okInfo ? ci.ptScreenPos.X : 0;
        int sy = okInfo ? ci.ptScreenPos.Y : 0;

        bool insideClient = false;
        bool isForeground = false;
        int cx = sx, cy = sy;
        if (hwnd != IntPtr.Zero && IsWindow(hwnd))
        {
            isForeground = (GetForegroundWindow() == hwnd);
            var info = WindowInfoOf(hwnd);
            if (info != null)
            {
                int left = Convert.ToInt32(info["client_x"]);
                int top = Convert.ToInt32(info["client_y"]);
                int w = Convert.ToInt32(info["client_width"]);
                int h = Convert.ToInt32(info["client_height"]);
                cx = sx - left;
                cy = sy - top;
                insideClient = (cx >= 0 && cy >= 0 && cx < w && cy < h);
            }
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
        public int W;
        public int H;
        public float[] BaselineRgb; // downsampled RGB triplets
        public int Frames;
    }

    private static readonly object RoiDiffLock = new object();
    private static readonly Dictionary<string, RoiDiffSlotState> RoiDiffSlots = new Dictionary<string, RoiDiffSlotState>(StringComparer.OrdinalIgnoreCase);
    private static float[] _roiDiffScratchBuf = null;

    private static void ReleaseRoiDiffScratch(bool clearSlots)
    {
        lock (RoiDiffLock)
        {
            _roiDiffScratchBuf = null;
            if (clearSlots) RoiDiffSlots.Clear();
        }
    }

    private static Dictionary<string, object> RoiDiffReset(Dictionary<string, object> p)
    {
        string slot = GetString(p, "slot").Trim();
        lock (RoiDiffLock)
        {
            if (slot.Length == 0) RoiDiffSlots.Clear();
            else RoiDiffSlots.Remove(slot);
        }
        return Ok("ok", true, "slot", slot);
    }

    private static Dictionary<string, object> RoiDiffData(ImageData data, Dictionary<string, object> p, int ox, int oy)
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
            if (reset || !RoiDiffSlots.TryGetValue(slot, out st) || st.W != gw || st.H != gh || st.BaselineRgb == null || st.BaselineRgb.Length != curLen)
            {
                float[] baseCopy = new float[curLen];
                Buffer.BlockCopy(cur, 0, baseCopy, 0, curLen * sizeof(float));
                st = new RoiDiffSlotState { W = gw, H = gh, BaselineRgb = baseCopy, Frames = 1 };
                RoiDiffSlots[slot] = st;
                frames = 1;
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
