using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

internal static partial class Program
{
    /* ───────────────── Fast Pinned DIBSection Screen Capture (GAP-41) ───────────────── */

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        public uint bmiColors;
    }

    [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr hObject);
    [DllImport("gdi32.dll")] private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint iUsage, out IntPtr ppvBits, IntPtr hSection, uint dwOffset);

    private static readonly object FastDibLock = new object();
    private static IntPtr _dibMemDc = IntPtr.Zero;
    private static IntPtr _dibBmp = IntPtr.Zero;
    private static IntPtr _dibOldObj = IntPtr.Zero;
    private static IntPtr _dibBits = IntPtr.Zero;
    private static int _dibW = 0;
    private static int _dibH = 0;
    private static byte[] _dibReuseBuf = null;

    private static void EnsureFastDib(int w, int h)
    {
        if (_dibMemDc != IntPtr.Zero && _dibBmp != IntPtr.Zero && _dibW >= w && _dibH >= h && _dibW <= w * 2 + 256 && _dibH <= h * 2 + 256)
            return;

        if (_dibMemDc != IntPtr.Zero && _dibOldObj != IntPtr.Zero)
        {
            SelectObject(_dibMemDc, _dibOldObj);
            _dibOldObj = IntPtr.Zero;
        }
        if (_dibBmp != IntPtr.Zero) { DeleteObject(_dibBmp); _dibBmp = IntPtr.Zero; }
        if (_dibMemDc != IntPtr.Zero) { DeleteDC(_dibMemDc); _dibMemDc = IntPtr.Zero; }

        IntPtr screenDc = GetDC(IntPtr.Zero);
        try
        {
            _dibMemDc = CreateCompatibleDC(screenDc);
            var bmi = new BITMAPINFO();
            bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
            bmi.bmiHeader.biWidth = w;
            bmi.bmiHeader.biHeight = -h; // top-down BGRA
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = 0; // BI_RGB
            IntPtr bits;
            _dibBmp = CreateDIBSection(_dibMemDc, ref bmi, 0, out bits, IntPtr.Zero, 0);
            if (_dibBmp == IntPtr.Zero || bits == IntPtr.Zero)
                throw new Exception("CreateDIBSection failed");
            _dibBits = bits;
            _dibOldObj = SelectObject(_dibMemDc, _dibBmp);
            _dibW = w;
            _dibH = h;
            _dibReuseBuf = new byte[w * h * 4];
        }
        finally
        {
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static ImageData CaptureFastScreenRegionData(int screenX, int screenY, int w, int h, bool copyToNewBuffer)
    {
        if (w <= 0 || h <= 0) return null;
        lock (FastDibLock)
        {
            EnsureFastDib(w, h);
            IntPtr srcDc = GetDC(IntPtr.Zero);
            if (srcDc == IntPtr.Zero) return null;
            try
            {
                bool ok = BitBlt(_dibMemDc, 0, 0, w, h, srcDc, screenX, screenY, 0x00CC0020);
                if (!ok) return null;
            }
            finally
            {
                ReleaseDC(IntPtr.Zero, srcDc);
            }

            int byteCount = w * h * 4;
            byte[] dst;
            if (copyToNewBuffer)
            {
                dst = new byte[byteCount];
            }
            else
            {
                if (_dibReuseBuf == null || _dibReuseBuf.Length < byteCount)
                    _dibReuseBuf = new byte[byteCount];
                dst = _dibReuseBuf;
            }

            if (_dibW == w)
            {
                Marshal.Copy(_dibBits, dst, 0, byteCount);
            }
            else
            {
                int srcStride = _dibW * 4;
                int dstStride = w * 4;
                long basePtr = _dibBits.ToInt64();
                for (int y = 0; y < h; y++)
                    Marshal.Copy(new IntPtr(basePtr + (long)y * srcStride), dst, y * dstStride, dstStride);
            }
            return new ImageData { W = w, H = h, Bgra = dst };
        }
    }

    private static Bitmap CaptureFastScreenBitmap(int screenX, int screenY, int w, int h)
    {
        var data = CaptureFastScreenRegionData(screenX, screenY, w, h, false);
        if (data == null) return null;
        var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        var rect = new Rectangle(0, 0, w, h);
        var bd = bmp.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try
        {
            int rowBytes = w * 4;
            long dstBase = bd.Scan0.ToInt64();
            for (int y = 0; y < h; y++)
                Marshal.Copy(data.Bgra, y * rowBytes, new IntPtr(dstBase + (long)y * bd.Stride), rowBytes);
        }
        finally { bmp.UnlockBits(bd); }
        return bmp;
    }

    private static bool TryComputeChecksBoundingBox(object rawChecks, int clientW, int clientH, out Rectangle bbox)
    {
        bbox = new Rectangle(0, 0, clientW, clientH);
        var list = rawChecks as System.Collections.IEnumerable;
        if (list == null) return false;

        int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
        int count = 0;
        foreach (var item in list)
        {
            var chk = item as Dictionary<string, object>;
            if (chk == null) continue;
            string kind = GetString(chk, "kind").Trim().ToLowerInvariant();
            if (kind == "cursor_state" || kind == "audio_rms_spike" || kind == "audio_band_energy" || kind == "audio_template_match")
            {
                continue;
            }
            if (kind == "pixels")
            {
                object rawPts = null;
                chk.TryGetValue("points", out rawPts);
                string s = rawPts as string;
                if (string.IsNullOrEmpty(s)) return false;
                bool any = false;
                foreach (var rawLine in s.Split(new[] { '\r', '\n', ';' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    var parts = rawLine.Trim().Split(new[] { ',', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length < 3) continue;
                    int px, py;
                    if (!int.TryParse(parts[0], out px) || !int.TryParse(parts[1], out py)) continue;
                    if (px < minX) minX = px;
                    if (py < minY) minY = py;
                    if (px + 1 > maxX) maxX = px + 1;
                    if (py + 1 > maxY) maxY = py + 1;
                    any = true;
                }
                if (!any) return false;
                count++;
                continue;
            }
            if (kind == "radial_fill" && chk.ContainsKey("cx") && chk.ContainsKey("cy"))
            {
                int cx = GetInt(chk, "cx", 0);
                int cy = GetInt(chk, "cy", 0);
                int rOut = Math.Max(2, GetInt(chk, "rOuter", 32)) + 2;
                int rx = Math.Max(0, cx - rOut);
                int ry = Math.Max(0, cy - rOut);
                int rMaxX = Math.Min(clientW, cx + rOut + 1);
                int rMaxY = Math.Min(clientH, cy + rOut + 1);
                if (rx < minX) minX = rx;
                if (ry < minY) minY = ry;
                if (rMaxX > maxX) maxX = rMaxX;
                if (rMaxY > maxY) maxY = rMaxY;
                count++;
                continue;
            }
            if (!chk.ContainsKey("region") || chk["region"] == null || Convert.ToString(chk["region"]).Trim().Length == 0)
                return false;
            var r = RegionOf(chk, clientW, clientH);
            if (r.X < minX) minX = r.X;
            if (r.Y < minY) minY = r.Y;
            if (r.Right > maxX) maxX = r.Right;
            if (r.Bottom > maxY) maxY = r.Bottom;
            count++;
        }
        if (count == 0 || maxX <= minX || maxY <= minY) return false;
        int pad = 2;
        int bx = Math.Max(0, minX - pad);
        int by = Math.Max(0, minY - pad);
        int bw = Math.Min(clientW - bx, (maxX - minX) + pad * 2);
        int bh = Math.Min(clientH - by, (maxY - minY) + pad * 2);
        if (bw <= 0 || bh <= 0) return false;
        bbox = new Rectangle(bx, by, bw, bh);
        return true;
    }

    /* ───────────────── HSV & Color Predicate Helpers (GAP-42) ───────────────── */

    private struct ColorPredicate
    {
        public bool UseRgb;
        public int R, G, B, Tol;
        public bool OpenCvSpace; // true: H 0..180, S 0..255, V 0..255; false: H 0..360, S 0..100, V 0..100
        public double HMin, HMax, SMin, SMax, VMin, VMax;
        public bool WrapHue;
    }

    private static ColorPredicate ParseColorPredicate(Dictionary<string, object> p)
    {
        var pred = new ColorPredicate();
        string hex = GetString(p, "color").Trim();
        if (hex.Length > 0)
        {
            int[] rgb = ParseHexColor(hex);
            pred.UseRgb = true;
            pred.R = rgb[0];
            pred.G = rgb[1];
            pred.B = rgb[2];
            pred.Tol = Math.Max(0, Math.Min(255, GetInt(p, "tolerance", 28)));
            return pred;
        }
        string space = GetString(p, "hsvSpace").Trim().ToLowerInvariant();
        pred.OpenCvSpace = (space == "opencv" || space == "cv");
        if (pred.OpenCvSpace)
        {
            pred.HMin = GetDouble(p, "hMin", 0.0);
            pred.HMax = GetDouble(p, "hMax", 180.0);
            pred.SMin = GetDouble(p, "sMin", 0.0);
            pred.SMax = GetDouble(p, "sMax", 255.0);
            pred.VMin = GetDouble(p, "vMin", 0.0);
            pred.VMax = GetDouble(p, "vMax", 255.0);
        }
        else
        {
            pred.HMin = GetDouble(p, "hMin", 0.0);
            pred.HMax = GetDouble(p, "hMax", 360.0);
            pred.SMin = GetDouble(p, "sMin", 0.0);
            pred.SMax = GetDouble(p, "sMax", 100.0);
            pred.VMin = GetDouble(p, "vMin", 0.0);
            pred.VMax = GetDouble(p, "vMax", 100.0);
        }
        pred.WrapHue = pred.HMin > pred.HMax;
        return pred;
    }

    private static void RgbToHsv(int r, int g, int b, bool openCvSpace, out double h, out double s, out double v)
    {
        int max = r > g ? (r > b ? r : b) : (g > b ? g : b);
        int min = r < g ? (r < b ? r : b) : (g < b ? g : b);
        int delta = max - min;

        double hDeg = 0.0;
        if (delta > 0)
        {
            if (max == r) hDeg = 60.0 * (((double)(g - b) / delta) % 6.0);
            else if (max == g) hDeg = 60.0 * (((double)(b - r) / delta) + 2.0);
            else hDeg = 60.0 * (((double)(r - g) / delta) + 4.0);
            if (hDeg < 0.0) hDeg += 360.0;
        }
        double s01 = max == 0 ? 0.0 : (double)delta / max;
        double v01 = max / 255.0;

        if (openCvSpace)
        {
            h = hDeg * 0.5;
            s = s01 * 255.0;
            v = v01 * 255.0;
        }
        else
        {
            h = hDeg;
            s = s01 * 100.0;
            v = v01 * 100.0;
        }
    }

    private static bool MatchesPredicate(ColorPredicate pred, int r, int g, int b)
    {
        if (pred.UseRgb)
        {
            return Math.Abs(r - pred.R) <= pred.Tol
                && Math.Abs(g - pred.G) <= pred.Tol
                && Math.Abs(b - pred.B) <= pred.Tol;
        }
        double h, s, v;
        RgbToHsv(r, g, b, pred.OpenCvSpace, out h, out s, out v);
        if (s < pred.SMin || s > pred.SMax || v < pred.VMin || v > pred.VMax) return false;
        if (pred.WrapHue) return (h >= pred.HMin || h <= pred.HMax);
        return (h >= pred.HMin && h <= pred.HMax);
    }

    private static Rectangle RegionOfOffset(Dictionary<string, object> p, int imgW, int imgH, int ox, int oy)
    {
        var r = RegionOf(p, imgW + ox, imgH + oy);
        int rx = Math.Max(0, Math.Min(r.X - ox, imgW - 1));
        int ry = Math.Max(0, Math.Min(r.Y - oy, imgH - 1));
        int rw = Math.Max(1, Math.Min(r.Width, imgW - rx));
        int rh = Math.Max(1, Math.Min(r.Height, imgH - ry));
        return new Rectangle(rx, ry, rw, rh);
    }

    /* ───────────────── 1. Linear Gauge / Progress Bar Reader (bar_fill) ───────────────── */

    private static Dictionary<string, object> MeasureBar(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return MeasureBarData(data, p, 0, 0);
    }

    private static Dictionary<string, object> MeasureBarData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        var pred = ParseColorPredicate(p);
        string orientation = GetString(p, "orientation").Trim().ToLowerInvariant();
        bool vertical = (orientation == "vertical" || orientation == "v");
        string dir = GetString(p, "direction").Trim().ToLowerInvariant();
        bool reverse = (dir == "rtl" || dir == "ttb");
        if (vertical && dir.Length == 0) reverse = false; // default btt (bottom-to-top)

        double minSliceCov = Math.Max(0.05, Math.Min(1.0, GetDouble(p, "minSliceCoverage", 0.30)));
        bool hasExplicitMinFill = p != null && (p.ContainsKey("minFillRatio") || p.ContainsKey("minFill"));
        double rawMinFill = (p != null && p.ContainsKey("minFillRatio"))
            ? GetDouble(p, "minFillRatio", 0.02)
            : GetDouble(p, "minFill", 0.02);
        double rawMaxFill = (p != null && p.ContainsKey("maxFillRatio"))
            ? GetDouble(p, "maxFillRatio", 1.0)
            : GetDouble(p, "maxFill", 1.0);
        double minFill = Math.Max(0.0, Math.Min(1.0, rawMinFill));
        double maxFill = Math.Max(0.0, Math.Min(1.0, rawMaxFill));
        int span = vertical ? region.Height : region.Width;
        int cross = vertical ? region.Width : region.Height;
        int defaultGap = Math.Max(4, Math.Min(48, span / 6));
        int rawGap = (p != null && p.ContainsKey("gapTolerance"))
            ? GetInt(p, "gapTolerance", defaultGap)
            : GetInt(p, "maxGapCols", defaultGap);
        int gapTol = Math.Max(0, rawGap);

        var sliceFilled = new bool[span];
        int totalFilledSlices = 0;

        for (int i = 0; i < span; i++)
        {
            int hits = 0;
            if (!vertical)
            {
                int px = reverse ? (region.Right - 1 - i) : (region.X + i);
                for (int y = region.Y; y < region.Bottom; y++)
                {
                    int idx = (y * data.W + px) * 4;
                    if (MatchesPredicate(pred, data.Bgra[idx + 2], data.Bgra[idx + 1], data.Bgra[idx]))
                        hits++;
                }
            }
            else
            {
                int py = reverse ? (region.Y + i) : (region.Bottom - 1 - i);
                int rowBase = py * data.W;
                for (int x = region.X; x < region.Right; x++)
                {
                    int idx = (rowBase + x) * 4;
                    if (MatchesPredicate(pred, data.Bgra[idx + 2], data.Bgra[idx + 1], data.Bgra[idx]))
                        hits++;
                }
            }
            if (cross > 0 && ((double)hits / cross) >= minSliceCov)
            {
                sliceFilled[i] = true;
                totalFilledSlices++;
            }
        }

        // Find contiguous extent from origin (allowing text-overlay gaps up to gapTol)
        int furthestFilled = -1;
        int gapRun = 0;
        int started = -1;
        for (int i = 0; i < span; i++)
        {
            if (sliceFilled[i])
            {
                if (started < 0)
                {
                    if (i > gapTol) break; // bar doesn't start near origin
                    started = i;
                }
                furthestFilled = i;
                gapRun = 0;
            }
            else if (started >= 0)
            {
                gapRun++;
                if (gapRun > gapTol) break;
            }
        }

        int filledSpan = furthestFilled >= 0 ? (furthestFilled + 1) : 0;
        double extentRatio = span > 0 ? (double)filledSpan / span : 0.0;
        double coverageRatio = span > 0 ? (double)totalFilledSlices / span : 0.0;
        string mode = GetString(p, "fillMode").Trim().ToLowerInvariant();
        double fillRatio = (mode == "coverage") ? coverageRatio : extentRatio;
        // GAP-118: Respect explicit low minFillRatio (e.g. 0.003 for tracking 600px+ bars down to <1% sliver)
        // instead of forcing a 4% (span/25) hard floor! Keep span/25 default when minFillRatio is omitted.
        int minActiveSlices = hasExplicitMinFill
            ? Math.Max(1, (int)Math.Ceiling(span * minFill))
            : Math.Max(2, span / 25);
        bool active = totalFilledSlices >= minActiveSlices;
        bool matched = active && fillRatio >= minFill && fillRatio <= maxFill;

        return Ok(
            "found", active,
            "matched", matched,
            "active", active,
            "fillRatio", Math.Round(fillRatio, 4),
            "extentRatio", Math.Round(extentRatio, 4),
            "coverageRatio", Math.Round(coverageRatio, 4),
            "filledSpan", filledSpan,
            "totalSpan", span,
            "centerX", region.X + ox + region.Width / 2,
            "centerY", region.Y + oy + region.Height / 2
        );
    }

    /* ───────────────── 2. Circular Ring / Cooldown Gauge Reader (radial_fill) ───────────────── */

    private static Dictionary<string, object> MeasureRadial(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return MeasureRadialData(data, p, 0, 0);
    }

    private static Dictionary<string, object> MeasureRadialData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        double cx, cy, rInner, rOuter;
        if (p.ContainsKey("cx") && p.ContainsKey("cy"))
        {
            cx = GetDouble(p, "cx", 0) - ox;
            cy = GetDouble(p, "cy", 0) - oy;
            rOuter = Math.Max(3.0, GetDouble(p, "rOuter", 34.0));
            rInner = Math.Max(1.0, Math.Min(rOuter - 1.0, GetDouble(p, "rInner", rOuter * 0.78)));
        }
        else
        {
            var reg = RegionOfOffset(p, data.W, data.H, ox, oy);
            cx = reg.X + reg.Width * 0.5;
            cy = reg.Y + reg.Height * 0.5;
            double half = Math.Min(reg.Width, reg.Height) * 0.5;
            rOuter = Math.Max(3.0, GetDouble(p, "rOuter", half * 0.94));
            rInner = Math.Max(1.0, Math.Min(rOuter - 1.0, GetDouble(p, "rInner", half * 0.72)));
        }

        var pred = ParseColorPredicate(p);
        int rawSectors = (p != null && p.ContainsKey("sectors"))
            ? GetInt(p, "sectors", 36)
            : GetInt(p, "samples", 36);
        int sectors = Math.Max(8, Math.Min(180, rawSectors));
        double startAngleDeg = GetDouble(p, "startAngleDeg", -90.0);
        bool clockwise = GetBool(p, "clockwise", true);
        double rawMinFill = (p != null && p.ContainsKey("minFillRatio"))
            ? GetDouble(p, "minFillRatio", 0.85)
            : GetDouble(p, "minFill", 0.85);
        double rawMaxFill = (p != null && p.ContainsKey("maxFillRatio"))
            ? GetDouble(p, "maxFillRatio", 1.0)
            : GetDouble(p, "maxFill", 1.0);
        double minFill = Math.Max(0.0, Math.Min(1.0, rawMinFill));
        double maxFill = Math.Max(0.0, Math.Min(1.0, rawMaxFill));

        int matchedSectors = 0;
        double sumS = 0.0, sumV = 0.0;
        int ringSamples = 0;
        double dirSign = clockwise ? 1.0 : -1.0;

        for (int sIdx = 0; sIdx < sectors; sIdx++)
        {
            double angRad = (startAngleDeg + dirSign * (360.0 * sIdx / sectors)) * Math.PI / 180.0;
            double cosA = Math.Cos(angRad);
            double sinA = Math.Sin(angRad);
            int hitInSector = 0;
            for (int ri = 0; ri < 3; ri++)
            {
                double r = rInner + (rOuter - rInner) * (ri * 0.5);
                int px = (int)Math.Round(cx + cosA * r);
                int py = (int)Math.Round(cy + sinA * r);
                if (px < 0 || px >= data.W || py < 0 || py >= data.H) continue;
                int idx = (py * data.W + px) * 4;
                int bb = data.Bgra[idx], gg = data.Bgra[idx + 1], rr = data.Bgra[idx + 2];
                if (MatchesPredicate(pred, rr, gg, bb)) hitInSector++;
                double hh, ss, vv;
                RgbToHsv(rr, gg, bb, false, out hh, out ss, out vv);
                sumS += ss; sumV += vv; ringSamples++;
            }
            if (hitInSector > 0) matchedSectors++;
        }

        // Also measure inner core brightness & saturation (for ready vs darkened CD detection)
        double innerSumV = 0.0, innerSumS = 0.0;
        int innerSamples = 0;
        int innerR = Math.Max(2, (int)Math.Round(rInner * 0.72));
        int step = Math.Max(2, innerR / 6);
        int iMinX = Math.Max(0, (int)Math.Round(cx) - innerR);
        int iMaxX = Math.Min(data.W - 1, (int)Math.Round(cx) + innerR);
        int iMinY = Math.Max(0, (int)Math.Round(cy) - innerR);
        int iMaxY = Math.Min(data.H - 1, (int)Math.Round(cy) + innerR);
        int r2 = innerR * innerR;
        for (int y = iMinY; y <= iMaxY; y += step)
        {
            double dy = y - cy;
            for (int x = iMinX; x <= iMaxX; x += step)
            {
                double dx = x - cx;
                if (dx * dx + dy * dy > r2) continue;
                int idx = (y * data.W + x) * 4;
                double hh, ss, vv;
                RgbToHsv(data.Bgra[idx + 2], data.Bgra[idx + 1], data.Bgra[idx], false, out hh, out ss, out vv);
                innerSumV += vv;
                innerSumS += ss;
                innerSamples++;
            }
        }

        double fillRatio = (double)matchedSectors / sectors;
        double meanV = ringSamples > 0 ? sumV / ringSamples : 0.0;
        double meanS = ringSamples > 0 ? sumS / ringSamples : 0.0;
        double innerMeanV = innerSamples > 0 ? innerSumV / innerSamples : 0.0;
        double innerMeanS = innerSamples > 0 ? innerSumS / innerSamples : 0.0;
        double minInnerV = GetDouble(p, "minInnerV", 0.0);
        double maxInnerV = GetDouble(p, "maxInnerV", 100.0);
        bool innerOk = innerMeanV >= minInnerV && innerMeanV <= maxInnerV;
        bool matched = fillRatio >= minFill && fillRatio <= maxFill && innerOk;

        return Ok(
            "found", matched,
            "matched", matched,
            "fillRatio", Math.Round(fillRatio, 4),
            "full", fillRatio >= 0.90,
            "matchedSectors", matchedSectors,
            "sectors", sectors,
            "meanV", Math.Round(meanV, 2),
            "meanS", Math.Round(meanS, 2),
            "innerMeanV", Math.Round(innerMeanV, 2),
            "innerMeanS", Math.Round(innerMeanS, 2),
            "centerX", (int)Math.Round(cx + ox),
            "centerY", (int)Math.Round(cy + oy)
        );
    }

    /* ───────────────── 3. Fast HSV Ratio & Multi-Blob Detector (hsv_ratio / hsv_blobs) ───────────────── */

    private static Dictionary<string, object> HsvRatioRpc(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return HsvRatioData(data, p, 0, 0);
    }

    private static Dictionary<string, object> HsvRatioData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        var pred = ParseColorPredicate(p);
        int step = Math.Max(1, Math.Min(8, GetInt(p, "step", 1)));
        double minRatio = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "minRatio", 0.02)));
        double maxRatio = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "maxRatio", 1.0)));
        int minCount = Math.Max(0, GetInt(p, "minCount", 8));

        long count = 0, total = 0, sx = 0, sy = 0;
        double sumV = 0.0, sumS = 0.0;
        for (int y = region.Y; y < region.Bottom; y += step)
        {
            int rowBase = y * data.W;
            for (int x = region.X; x < region.Right; x += step)
            {
                total++;
                int idx = (rowBase + x) * 4;
                int bb = data.Bgra[idx], gg = data.Bgra[idx + 1], rr = data.Bgra[idx + 2];
                if (MatchesPredicate(pred, rr, gg, bb))
                {
                    count++;
                    sx += x + ox;
                    sy += y + oy;
                }
                double hh, ss, vv;
                RgbToHsv(rr, gg, bb, false, out hh, out ss, out vv);
                sumV += vv;
                sumS += ss;
            }
        }
        double ratio = total > 0 ? (double)count / total : 0.0;
        long estCount = count * step * step;
        bool matched = estCount >= minCount && ratio >= minRatio && ratio <= maxRatio;
        return Ok(
            "found", matched,
            "matched", matched,
            "ratio", Math.Round(ratio, 5),
            "count", estCount,
            "total", total * step * step,
            "meanV", total > 0 ? Math.Round(sumV / total, 2) : 0.0,
            "meanS", total > 0 ? Math.Round(sumS / total, 2) : 0.0,
            "centerX", count > 0 ? (int)(sx / count) : 0,
            "centerY", count > 0 ? (int)(sy / count) : 0
        );
    }

    private static void ReleaseIdleFastDib()
    {
        lock (FastDibLock)
        {
            if (_dibMemDc != IntPtr.Zero && _dibOldObj != IntPtr.Zero)
            {
                SelectObject(_dibMemDc, _dibOldObj);
                _dibOldObj = IntPtr.Zero;
            }
            if (_dibBmp != IntPtr.Zero) { DeleteObject(_dibBmp); _dibBmp = IntPtr.Zero; }
            if (_dibMemDc != IntPtr.Zero) { DeleteDC(_dibMemDc); _dibMemDc = IntPtr.Zero; }
            _dibBits = IntPtr.Zero;
            _dibW = 0;
            _dibH = 0;
            _dibReuseBuf = null;
        }
    }

    private static readonly object HsvBlobsScratchLock = new object();
    private static byte[] _blobMaskBuf = null;
    private static byte[] _blobVisitedBuf = null;
    private static int[] _blobQueueBuf = null;

    private static void ReleaseRealtimeScratchBuffers()
    {
        _scanBgraScratch = null;
        lock (HsvBlobsScratchLock)
        {
            _blobMaskBuf = null;
            _blobVisitedBuf = null;
            _blobQueueBuf = null;
        }
    }

    private static Dictionary<string, object> HsvBlobsData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        var pred = ParseColorPredicate(p);
        int step = Math.Max(1, Math.Min(8, GetInt(p, "step", 2)));
        int gw = (region.Width + step - 1) / step;
        int gh = (region.Height + step - 1) / step;
        if (gw <= 0 || gh <= 0)
            return Ok("found", false, "matched", false, "count", 0, "blobs", new List<object>());

        int need = gw * gh;
        int minArea = Math.Max(1, GetInt(p, "minArea", 24));
        int maxArea = GetInt(p, "maxArea", 0);
        int minWidth = GetInt(p, "minWidth", 0);
        int maxWidth = GetInt(p, "maxWidth", 0);
        int minHeight = GetInt(p, "minHeight", 0);
        int maxHeight = GetInt(p, "maxHeight", 0);
        double minAspect = GetDouble(p, "minAspect", 0.0);
        double maxAspect = GetDouble(p, "maxAspect", 0.0);
        int maxBlobs = Math.Max(1, Math.Min(32, GetInt(p, "maxBlobs", 8)));
        string sortBy = GetString(p, "sortBy").Trim().ToLowerInvariant();
        double refCx = region.X + ox + region.Width * 0.5;
        double refCy = region.Y + oy + region.Height * 0.5;

        var blobs = new List<Dictionary<string, object>>();
        int cellArea = step * step;

        lock (HsvBlobsScratchLock)
        {
            if (_blobMaskBuf == null || _blobMaskBuf.Length < need) _blobMaskBuf = new byte[need];
            if (_blobVisitedBuf == null || _blobVisitedBuf.Length < need) _blobVisitedBuf = new byte[need];
            if (_blobQueueBuf == null || _blobQueueBuf.Length < need) _blobQueueBuf = new int[need];

            byte[] mask = _blobMaskBuf;
            byte[] visited = _blobVisitedBuf;
            int[] queue = _blobQueueBuf;
            Array.Clear(mask, 0, need);
            Array.Clear(visited, 0, need);

            for (int gy = 0; gy < gh; gy++)
            {
                int py = region.Y + gy * step;
                int rowBase = py * data.W;
                int mRow = gy * gw;
                for (int gx = 0; gx < gw; gx++)
                {
                    int px = region.X + gx * step;
                    int idx = (rowBase + px) * 4;
                    if (MatchesPredicate(pred, data.Bgra[idx + 2], data.Bgra[idx + 1], data.Bgra[idx]))
                        mask[mRow + gx] = 1;
                }
            }

            for (int gy = 0; gy < gh; gy++)
            {
                for (int gx = 0; gx < gw; gx++)
                {
                    int startIdx = gy * gw + gx;
                    if (mask[startIdx] == 0 || visited[startIdx] != 0) continue;

                    int qh = 0, qt = 0;
                    queue[qt++] = startIdx;
                    visited[startIdx] = 1;

                    int cells = 0;
                    int bMinX = gx, bMaxX = gx, bMinY = gy, bMaxY = gy;
                    long sumX = 0, sumY = 0;

                    while (qh < qt)
                    {
                        int cur = queue[qh++];
                        int cx = cur % gw;
                        int cy = cur / gw;
                        cells++;
                        sumX += cx;
                        sumY += cy;
                        if (cx < bMinX) bMinX = cx;
                        if (cx > bMaxX) bMaxX = cx;
                        if (cy < bMinY) bMinY = cy;
                        if (cy > bMaxY) bMaxY = cy;

                        // 4-neighbor BFS
                        if (cx > 0) { int n = cur - 1; if (mask[n] != 0 && visited[n] == 0) { visited[n] = 1; queue[qt++] = n; } }
                        if (cx + 1 < gw) { int n = cur + 1; if (mask[n] != 0 && visited[n] == 0) { visited[n] = 1; queue[qt++] = n; } }
                        if (cy > 0) { int n = cur - gw; if (mask[n] != 0 && visited[n] == 0) { visited[n] = 1; queue[qt++] = n; } }
                        if (cy + 1 < gh) { int n = cur + gw; if (mask[n] != 0 && visited[n] == 0) { visited[n] = 1; queue[qt++] = n; } }
                    }

                    int areaPx = cells * cellArea;
                    if (areaPx < minArea) continue;
                    if (maxArea > 0 && areaPx > maxArea) continue;

                    int x = region.X + ox + bMinX * step;
                    int y = region.Y + oy + bMinY * step;
                    int bw = (bMaxX - bMinX + 1) * step;
                    int bh = (bMaxY - bMinY + 1) * step;
                    if (minWidth > 0 && bw < minWidth) continue;
                    if (maxWidth > 0 && bw > maxWidth) continue;
                    if (minHeight > 0 && bh < minHeight) continue;
                    if (maxHeight > 0 && bh > maxHeight) continue;
                    double aspect = bh > 0 ? (double)bw / bh : 0.0;
                    if (minAspect > 0.0 && aspect < minAspect) continue;
                    if (maxAspect > 0.0 && aspect > maxAspect) continue;

                    int centerX = region.X + ox + (int)Math.Round(((double)sumX / cells) * step);
                    int centerY = region.Y + oy + (int)Math.Round(((double)sumY / cells) * step);

                    blobs.Add(Ok(
                        "x", x, "y", y, "width", bw, "height", bh,
                        "centerX", centerX, "centerY", centerY,
                        "area", areaPx,
                        "aspectRatio", Math.Round(aspect, 2)
                    ));
                }
            }
        }

        if (sortBy == "center")
        {
            blobs.Sort((a, b) =>
            {
                double da = Math.Pow(Convert.ToDouble(a["centerX"]) - refCx, 2) + Math.Pow(Convert.ToDouble(a["centerY"]) - refCy, 2);
                double db = Math.Pow(Convert.ToDouble(b["centerX"]) - refCx, 2) + Math.Pow(Convert.ToDouble(b["centerY"]) - refCy, 2);
                return da.CompareTo(db);
            });
        }
        else if (sortBy == "top")
        {
            blobs.Sort((a, b) => Convert.ToInt32(a["y"]).CompareTo(Convert.ToInt32(b["y"])));
        }
        else
        {
            blobs.Sort((a, b) => Convert.ToInt32(b["area"]).CompareTo(Convert.ToInt32(a["area"])));
        }

        if (blobs.Count > maxBlobs) blobs.RemoveRange(maxBlobs, blobs.Count - maxBlobs);
        bool found = blobs.Count > 0;
        var outList = new List<object>(blobs.Count);
        foreach (var b in blobs) outList.Add(b);
        var res = Ok("found", found, "matched", found, "count", blobs.Count, "blobs", outList);
        if (found)
        {
            var best = blobs[0];
            res["best"] = best;
            res["x"] = best["x"];
            res["y"] = best["y"];
            res["width"] = best["width"];
            res["height"] = best["height"];
            res["centerX"] = best["centerX"];
            res["centerY"] = best["centerY"];
            res["area"] = best["area"];
        }
        else
        {
            res["centerX"] = 0;
            res["centerY"] = 0;
            res["area"] = 0;
        }
        return res;
    }

    /* ───────────────── 4. Temporal Flash / Spike Detector (flash_spike) ───────────────── */

    private sealed class FlashSlotState
    {
        public double EmaRatio;
        public int Frames;
    }

    private static readonly object FlashLock = new object();
    private static readonly Dictionary<string, FlashSlotState> FlashSlots = new Dictionary<string, FlashSlotState>(StringComparer.OrdinalIgnoreCase);

    private static Dictionary<string, object> FlashSpikeReset(Dictionary<string, object> p)
    {
        string slot = GetString(p, "slot").Trim();
        lock (FlashLock)
        {
            if (slot.Length == 0) FlashSlots.Clear();
            else FlashSlots.Remove(slot);
        }
        return Ok("ok", true, "slot", slot);
    }

    private static Dictionary<string, object> FlashSpikeData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        var pred = ParseColorPredicate(p);
        int step = Math.Max(1, Math.Min(10, GetInt(p, "step", 3)));
        string slot = GetString(p, "slot").Trim();
        if (slot.Length == 0) slot = GetString(p, "id").Trim();
        if (slot.Length == 0) slot = "default";

        double emaAlpha = Math.Max(0.01, Math.Min(0.8, GetDouble(p, "emaAlpha", 0.14)));
        double minDelta = Math.Max(0.0005, GetDouble(p, "minDelta", 0.015));
        double minSpikeRatio = Math.Max(1.05, GetDouble(p, "minSpikeRatio", 2.0));
        double minAbsRatio = Math.Max(0.0, GetDouble(p, "minRatio", 0.008));
        int warmupFrames = Math.Max(1, Math.Min(60, GetInt(p, "warmupFrames", 4)));
        bool reset = GetBool(p, "reset", false);

        long count = 0, total = 0, sx = 0, sy = 0;
        for (int y = region.Y; y < region.Bottom; y += step)
        {
            int rowBase = y * data.W;
            for (int x = region.X; x < region.Right; x += step)
            {
                total++;
                int idx = (rowBase + x) * 4;
                if (MatchesPredicate(pred, data.Bgra[idx + 2], data.Bgra[idx + 1], data.Bgra[idx]))
                {
                    count++;
                    sx += x + ox;
                    sy += y + oy;
                }
            }
        }

        double ratio = total > 0 ? (double)count / total : 0.0;
        double baseline = ratio;
        double delta = 0.0;
        double spikeRatio = 1.0;
        bool spiked = false;
        int frames = 0;

        lock (FlashLock)
        {
            FlashSlotState st;
            if (reset || !FlashSlots.TryGetValue(slot, out st))
            {
                st = new FlashSlotState { EmaRatio = ratio, Frames = 1 };
                FlashSlots[slot] = st;
                baseline = ratio;
                frames = 1;
            }
            else
            {
                baseline = st.EmaRatio;
                delta = ratio - baseline;
                spikeRatio = ratio / Math.Max(0.002, baseline);
                frames = st.Frames + 1;
                if (st.Frames >= warmupFrames && ratio >= minAbsRatio && delta >= minDelta && spikeRatio >= minSpikeRatio)
                {
                    spiked = true;
                    // Slow baseline adaptation during active spike to avoid self-erasing sustained flashes
                    st.EmaRatio = st.EmaRatio + (ratio - st.EmaRatio) * (emaAlpha * 0.15);
                }
                else
                {
                    st.EmaRatio = st.EmaRatio + (ratio - st.EmaRatio) * emaAlpha;
                }
                st.Frames = frames;
            }
        }

        return Ok(
            "found", spiked,
            "matched", spiked,
            "spiked", spiked,
            "ratio", Math.Round(ratio, 5),
            "baseline", Math.Round(baseline, 5),
            "delta", Math.Round(delta, 5),
            "spikeRatio", Math.Round(spikeRatio, 3),
            "count", count * step * step,
            "frames", frames,
            "centerX", count > 0 ? (int)(sx / count) : 0,
            "centerY", count > 0 ? (int)(sy / count) : 0
        );
    }
}
