using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;


internal static partial class Program
{
    /* ───────────────────────── Pixels ───────────────────────── */

    private sealed class ImageData
    {
        public int W;
        public int H;
        public byte[] Bgra;
        public long SourceVersion;
    }

    // Scan is synchronous on the helper's dispatch thread. Never attach this buffer to a cached frame.
    private static byte[] _scanBgraScratch;
    private static int _scanBufferGrows;
    private static ImageData ToScanBgra(Bitmap bmp, Rectangle rect)
    {
        int length = checked(rect.Width * rect.Height * 4);
        if (length <= 0 || length > MaxCaptureBudgetBytes) throw new Exception("scan: ROI exceeds capture budget");
        if (_scanBgraScratch == null || _scanBgraScratch.Length < length)
        {
            _scanBgraScratch = new byte[length];
            _scanBufferGrows++;
        }
        return CopyBgra(bmp, rect, _scanBgraScratch);
    }

    private static ImageData ToBgra(Bitmap bmp)
    {
        var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        return CopyBgra(bmp, rect, new byte[checked(rect.Width * rect.Height * 4)]);
    }

    private static ImageData CopyBgra(Bitmap bmp, Rectangle rect, byte[] bytes)
    {
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int stride = rect.Width * 4;
            if (data.Stride == stride) Marshal.Copy(data.Scan0, bytes, 0, stride * rect.Height);
            else for (int y = 0; y < rect.Height; y++)
                Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), bytes, y * stride, stride);
            return new ImageData { W = rect.Width, H = rect.Height, Bgra = bytes };
        }
        finally { bmp.UnlockBits(data); }
    }

    private static byte[] ToGray(ImageData img, Rectangle region)
    {
        var gray = new byte[region.Width * region.Height];
        for (int y = 0; y < region.Height; y++)
        {
            int src = ((region.Y + y) * img.W + region.X) * 4;
            int dst = y * region.Width;
            for (int x = 0; x < region.Width; x++)
            {
                int b = img.Bgra[src], g = img.Bgra[src + 1], r = img.Bgra[src + 2];
                gray[dst + x] = (byte)((b * 114 + g * 587 + r * 299) / 1000);
                src += 4;
            }
        }
        return gray;
    }

    private static byte[] DownsampleGray(byte[] src, int w, int h, int factor, out int outW, out int outH)
    {
        outW = Math.Max(1, w / factor);
        outH = Math.Max(1, h / factor);
        var dst = new byte[outW * outH];
        for (int y = 0; y < outH; y++)
        {
            for (int x = 0; x < outW; x++)
            {
                int sum = 0, count = 0;
                for (int dy = 0; dy < factor; dy++)
                {
                    int sy = y * factor + dy;
                    if (sy >= h) break;
                    for (int dx = 0; dx < factor; dx++)
                    {
                        int sx = x * factor + dx;
                        if (sx >= w) break;
                        sum += src[sy * w + sx];
                        count++;
                    }
                }
                dst[y * outW + x] = (byte)(count > 0 ? sum / count : 0);
            }
        }
        return dst;
    }

    private static Dictionary<string, object> ReadPixel(Dictionary<string, object> p)
    {
        int id = GetInt(p, "captureId", 0);
        lock (CaptureLock)
        {
            ImageData cached;
            if (CaptureBgra.TryGetValue(id, out cached))
            {
                int cx = Math.Max(0, Math.Min(GetInt(p, "x", 0), cached.W - 1));
                int cy = Math.Max(0, Math.Min(GetInt(p, "y", 0), cached.H - 1));
                int ci = (cy * cached.W + cx) * 4;
                int cb = cached.Bgra[ci], cg = cached.Bgra[ci + 1], cr = cached.Bgra[ci + 2];
                return Ok("r", cr, "g", cg, "b", cb, "hex", string.Format("#{0:x2}{1:x2}{2:x2}", cr, cg, cb), "x", cx, "y", cy);
            }
        }
        Bitmap bmp = GetCapture(p);
        int x = Math.Max(0, Math.Min(GetInt(p, "x", 0), bmp.Width - 1));
        int y = Math.Max(0, Math.Min(GetInt(p, "y", 0), bmp.Height - 1));
        var bd = bmp.LockBits(new Rectangle(x, y, 1, 1), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int px = Marshal.ReadInt32(bd.Scan0);
            int b = px & 0xFF, g = (px >> 8) & 0xFF, r = (px >> 16) & 0xFF;
            return Ok("r", r, "g", g, "b", b, "hex", string.Format("#{0:x2}{1:x2}{2:x2}", r, g, b), "x", x, "y", y);
        }
        finally { bmp.UnlockBits(bd); }
    }

    private static Bitmap GetCapture(Dictionary<string, object> p)
    {
        int id = GetInt(p, "captureId", 0);
        if (id > 0 && Captures.ContainsKey(id)) return Captures[id];
        throw new Exception("截图已失效，请重新截取");
    }

    private static Rectangle RegionOf(Dictionary<string, object> p, int w, int h)
    {
        int x = 0, y = 0, rw = w, rh = h;
        object raw;
        if (p != null && p.TryGetValue("region", out raw) && raw != null)
        {
            if (raw is Dictionary<string, object>)
            {
                var d = (Dictionary<string, object>)raw;
                x = (int)Math.Round(Convert.ToDouble(d.ContainsKey("x") ? d["x"] : 0));
                y = (int)Math.Round(Convert.ToDouble(d.ContainsKey("y") ? d["y"] : 0));
                rw = (int)Math.Round(Convert.ToDouble(d.ContainsKey("w") ? d["w"] : w));
                rh = (int)Math.Round(Convert.ToDouble(d.ContainsKey("h") ? d["h"] : h));
            }
            else if (raw is object[])
            {
                var a = (object[])raw;
                if (a.Length >= 4)
                {
                    x = (int)Math.Round(Convert.ToDouble(a[0])); y = (int)Math.Round(Convert.ToDouble(a[1]));
                    rw = (int)Math.Round(Convert.ToDouble(a[2])); rh = (int)Math.Round(Convert.ToDouble(a[3]));
                }
            }
            else
            {
                var parts = Convert.ToString(raw).Trim().Split(new[] { ',', ' ', ';', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length >= 4)
                {
                    x = (int)Math.Round(Convert.ToDouble(parts[0])); y = (int)Math.Round(Convert.ToDouble(parts[1]));
                    rw = (int)Math.Round(Convert.ToDouble(parts[2])); rh = (int)Math.Round(Convert.ToDouble(parts[3]));
                }
            }
        }
        x = Math.Max(0, Math.Min(x, w - 1));
        y = Math.Max(0, Math.Min(y, h - 1));
        rw = Math.Max(1, Math.Min(rw, w - x));
        rh = Math.Max(1, Math.Min(rh, h - y));
        return new Rectangle(x, y, rw, rh);
    }

    private static Dictionary<string, object> FindColor(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return FindColorData(data, p);
    }

    private static Dictionary<string, object> FindColorData(ImageData data, Dictionary<string, object> p)
    {
        var region = RegionOf(p, data.W, data.H);
        string hex = GetString(p, "color").Trim().TrimStart('#');
        if (hex.Length == 3) hex = new string(new[] { hex[0], hex[0], hex[1], hex[1], hex[2], hex[2] });
        if (hex.Length != 6) throw new Exception("颜色格式应为 #RRGGBB");
        int rr = Convert.ToInt32(hex.Substring(0, 2), 16);
        int gg = Convert.ToInt32(hex.Substring(2, 2), 16);
        int bb = Convert.ToInt32(hex.Substring(4, 2), 16);
        int tol = Math.Max(0, Math.Min(255, GetInt(p, "tolerance", 20)));
        long count = 0;
        int firstX = 0, firstY = 0;
        long sx = 0, sy = 0;
        int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
        for (int y = 0; y < region.Height; y++)
        {
            int i = ((region.Y + y) * data.W + region.X) * 4;
            for (int x = 0; x < region.Width; x++)
            {
                int b = data.Bgra[i], g = data.Bgra[i + 1], r = data.Bgra[i + 2];
                if (Math.Abs(b - bb) <= tol && Math.Abs(g - gg) <= tol && Math.Abs(r - rr) <= tol)
                {
                    if (count == 0) { firstX = x + region.X; firstY = y + region.Y; }
                    count++; sx += x + region.X; sy += y + region.Y;
                    if (x + region.X < minX) minX = x + region.X;
                    if (y + region.Y < minY) minY = y + region.Y;
                    if (x + region.X > maxX) maxX = x + region.X;
                    if (y + region.Y > maxY) maxY = y + region.Y;
                }
                i += 4;
            }
        }
        if (count == 0) return Ok("found", false, "count", 0, "x", 0, "y", 0, "width", 0, "height", 0, "centerX", 0, "centerY", 0);
        return Ok("found", true, "count", count, "x", firstX, "y", firstY,
            "width", maxX - minX + 1, "height", maxY - minY + 1,
            "centerX", (int)(sx / count), "centerY", (int)(sy / count));
    }

    private static int[] ParseHexColor(string hexInput)
    {
        string hex = (hexInput ?? "").Trim().TrimStart('#');
        if (hex.Length == 3) hex = new string(new[] { hex[0], hex[0], hex[1], hex[1], hex[2], hex[2] });
        if (hex.Length != 6) throw new Exception("颜色格式应为 #RRGGBB: " + hexInput);
        return new[] {
            Convert.ToInt32(hex.Substring(0, 2), 16),
            Convert.ToInt32(hex.Substring(2, 2), 16),
            Convert.ToInt32(hex.Substring(4, 2), 16)
        };
    }

    private static Dictionary<string, object> ColorRatio(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return ColorRatioData(data, p);
    }

    private static Dictionary<string, object> ColorRatioData(ImageData data, Dictionary<string, object> p)
    {
        var region = RegionOf(p, data.W, data.H);
        int[] rgb = ParseHexColor(GetString(p, "color"));
        int rr = rgb[0], gg = rgb[1], bb = rgb[2];
        int tol = Math.Max(0, Math.Min(255, GetInt(p, "tolerance", 25)));
        double minRatio = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "minRatio", 0.05)));
        int minCount = Math.Max(0, GetInt(p, "minCount", 10));
        long count = 0;
        long sx = 0, sy = 0;
        for (int y = 0; y < region.Height; y++)
        {
            int i = ((region.Y + y) * data.W + region.X) * 4;
            for (int x = 0; x < region.Width; x++)
            {
                int b = data.Bgra[i], g = data.Bgra[i + 1], r = data.Bgra[i + 2];
                if (Math.Abs(b - bb) <= tol && Math.Abs(g - gg) <= tol && Math.Abs(r - rr) <= tol)
                {
                    count++;
                    sx += x + region.X;
                    sy += y + region.Y;
                }
                i += 4;
            }
        }
        long total = (long)region.Width * region.Height;
        double ratio = total > 0 ? (double)count / total : 0.0;
        bool found = count >= minCount && ratio >= minRatio;
        return Ok(
            "found", found,
            "count", count,
            "total", total,
            "ratio", Math.Round(ratio, 5),
            "centerX", count > 0 ? (int)(sx / count) : 0,
            "centerY", count > 0 ? (int)(sy / count) : 0
        );
    }

    private static Dictionary<string, object> CheckPixels(Dictionary<string, object> p)
    {
        var data = GetCaptureBgra(GetInt(p, "captureId", 0));
        return CheckPixelsData(data, p);
    }

    private static Dictionary<string, object> CheckPixelsData(ImageData data, Dictionary<string, object> p)
    {
        string mode = GetString(p, "mode").Trim().ToLowerInvariant();
        if (mode != "any") mode = "all";

        var parsed = new List<Dictionary<string, object>>();
        object rawPoints = null;
        if (p != null) p.TryGetValue("points", out rawPoints);

        if (rawPoints is string)
        {
            string s = (string)rawPoints;
            foreach (var rawLine in s.Split(new[] { '\r', '\n', ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string line = rawLine.Trim();
                if (line.Length == 0 || line.StartsWith("#") && !line.Contains(",")) continue;
                var parts = line.Split(new[] { ',', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length < 3) continue;
                int px, py;
                if (!int.TryParse(parts[0], out px) || !int.TryParse(parts[1], out py)) continue;
                int tol = parts.Length >= 4 ? (int)Math.Round(Convert.ToDouble(parts[3])) : 25;
                parsed.Add(Ok("x", px, "y", py, "color", parts[2], "tolerance", tol));
            }
        }
        else if (rawPoints is System.Collections.IEnumerable)
        {
            foreach (var item in (System.Collections.IEnumerable)rawPoints)
            {
                var d = item as Dictionary<string, object>;
                if (d == null) continue;
                parsed.Add(d);
            }
        }

        int matchedCount = 0;
        int totalCount = parsed.Count;
        var samples = new List<object>();
        foreach (var pt in parsed)
        {
            int x = Math.Max(0, Math.Min(GetInt(pt, "x", 0), data.W - 1));
            int y = Math.Max(0, Math.Min(GetInt(pt, "y", 0), data.H - 1));
            int[] rgb = ParseHexColor(GetString(pt, "color"));
            int tol = Math.Max(0, Math.Min(255, GetInt(pt, "tolerance", 25)));
            int idx = (y * data.W + x) * 4;
            int b = data.Bgra[idx], g = data.Bgra[idx + 1], r = data.Bgra[idx + 2];
            bool okPt = Math.Abs(r - rgb[0]) <= tol && Math.Abs(g - rgb[1]) <= tol && Math.Abs(b - rgb[2]) <= tol;
            if (okPt) matchedCount++;
            samples.Add(Ok(
                "x", x, "y", y,
                "expected", GetString(pt, "color"),
                "actual", string.Format("#{0:x2}{1:x2}{2:x2}", r, g, b),
                "matched", okPt
            ));
        }
        bool matched = totalCount > 0 && (mode == "any" ? matchedCount > 0 : matchedCount == totalCount);
        return Ok("matched", matched, "matchedCount", matchedCount, "totalCount", totalCount, "samples", samples);
    }

    private static Dictionary<string, object> Compare(Dictionary<string, object> p)
    {
        Bitmap bmp = GetCapture(p);
        var region = RegionOf(p, bmp.Width, bmp.Height);
        string b64 = GetString(p, "image");
        using (var ms = new MemoryStream(Convert.FromBase64String(b64)))
        using (var baseline = new Bitmap(ms))
        using (var scaled = new Bitmap(region.Width, region.Height, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(scaled))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(baseline, 0, 0, region.Width, region.Height);
            }
            var a = ToBgra(bmp);
            var b = ToBgra(scaled);
            long diff = 0; long n = 0;
            for (int y = 0; y < region.Height; y++)
            {
                int ia = ((region.Y + y) * a.W + region.X) * 4;
                int ib = y * b.W * 4;
                for (int x = 0; x < region.Width; x++)
                {
                    diff += Math.Abs(a.Bgra[ia] - b.Bgra[ib]);
                    diff += Math.Abs(a.Bgra[ia + 1] - b.Bgra[ib + 1]);
                    diff += Math.Abs(a.Bgra[ia + 2] - b.Bgra[ib + 2]);
                    n += 3; ia += 4; ib += 4;
                }
            }
            double mean = n == 0 ? 0 : (double)diff / n;
            double similarity = Math.Max(0, Math.Min(100, 100 - mean / 255.0 * 100.0));
            return Ok("similarity", Math.Round(similarity, 2), "changed", similarity < 98.0, "meanDiff", Math.Round(mean, 2));
        }
    }

    private static Dictionary<string, object> RegionDiff(Dictionary<string, object> p)
    {
        int aId = GetInt(p, "captureId", 0), bId = GetInt(p, "otherCaptureId", 0);
        if (!Captures.ContainsKey(aId) || !Captures.ContainsKey(bId)) throw new Exception("截图已失效");
        var a = GetCaptureBgra(aId);
        var b = GetCaptureBgra(bId);
        return RegionDiffData(a, b, p);
    }

    private static Dictionary<string, object> RegionDiffData(ImageData a, ImageData b, Dictionary<string, object> p)
    {
        if (a.W != b.W || a.H != b.H) return Ok("meanDiff", 999.0);
        var region = RegionOf(p, a.W, a.H);
        long diff = 0; long n = 0;
        for (int y = 0; y < region.Height; y++)
        {
            int ia = ((region.Y + y) * a.W + region.X) * 4;
            for (int x = 0; x < region.Width; x++)
            {
                diff += Math.Abs(a.Bgra[ia] - b.Bgra[ia]);
                diff += Math.Abs(a.Bgra[ia + 1] - b.Bgra[ia + 1]);
                diff += Math.Abs(a.Bgra[ia + 2] - b.Bgra[ia + 2]);
                n += 3; ia += 4;
            }
        }
        return Ok("meanDiff", n == 0 ? 0.0 : Math.Round((double)diff / n, 2));
    }

    /* ───────────────────────── Template matching ───────────────────────── */

    // Replacing the oldest entry must not orphan it in the eviction queue.
    private static void QueueNewest(Queue<string> order, string key)
    {
        int count = order.Count;
        for (int i = 0; i < count; ++i)
        {
            string prior = order.Dequeue();
            if (prior != key) order.Enqueue(prior);
        }
        order.Enqueue(key);
    }

    private static void StoreTemplateCached(string cacheKey, Bitmap copy)
    {
        lock (TemplateLock)
        {
            long bytes = (long)copy.Width * copy.Height * 4L + 2L * cacheKey.Length;
            if (bytes > MaxTemplateBudgetBytes)
            {
                copy.Dispose();
                throw new Exception("template exceeds byte budget");
            }
            Bitmap existing;
            if (TemplateCache.TryGetValue(cacheKey, out existing))
            {
                try { existing.Dispose(); } catch { }
                long oldB;
                if (TemplateBytes.TryGetValue(cacheKey, out oldB))
                {
                    _totalTemplateBytes = Math.Max(0L, _totalTemplateBytes - oldB);
                    TemplateBytes.Remove(cacheKey);
                }
            }
            QueueNewest(TemplateOrder, cacheKey);
            TemplateCache[cacheKey] = copy;
            TemplateBytes[cacheKey] = bytes;
            _totalTemplateBytes += bytes;

            while (TemplateOrder.Count > 0 && !TemplateCache.ContainsKey(TemplateOrder.Peek()))
                TemplateOrder.Dequeue();

            while (TemplateCache.Count > MaxTemplateCount || _totalTemplateBytes > MaxTemplateBudgetBytes)
            {
                if (TemplateOrder.Count == 0) break;
                string old = TemplateOrder.Dequeue();
                Bitmap oldBmp;
                if (TemplateCache.TryGetValue(old, out oldBmp))
                {
                    try { oldBmp.Dispose(); } catch { }
                    TemplateCache.Remove(old);
                }
                long oldBytes;
                if (TemplateBytes.TryGetValue(old, out oldBytes))
                {
                    _totalTemplateBytes = Math.Max(0L, _totalTemplateBytes - oldBytes);
                    TemplateBytes.Remove(old);
                }
            }
        }
    }

    private static int ClearTemplateCache()
    {
        lock (TemplateLock)
        {
            int count = TemplateCache.Count;
            foreach (var kv in TemplateCache)
            {
                try { kv.Value.Dispose(); } catch { }
            }
            TemplateCache.Clear();
            TemplateBytes.Clear();
            TemplateOrder.Clear();
            _totalTemplateBytes = 0;
            return count;
        }
    }

    private static Bitmap GetTemplateForParams(Dictionary<string, object> p)
    {
        string key = GetString(p, "templateKey").Trim();
        string b64 = GetString(p, "image");
        if (string.IsNullOrEmpty(b64))
        {
            lock (TemplateLock)
            {
                if (key.Length > 0 && TemplateCache.ContainsKey(key)) return TemplateCache[key];
            }
            if (key.Length > 0) throw new Exception("template_not_cached");
            throw new Exception("模板图片为空");
        }
        string cacheKey = key.Length > 0 ? key : b64;
        lock (TemplateLock)
        {
            if (TemplateCache.ContainsKey(cacheKey)) return TemplateCache[cacheKey];
        }
        byte[] bytes = Convert.FromBase64String(b64);
        using (var ms = new MemoryStream(bytes))
        using (var src = new Bitmap(ms))
        {
            var copy = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(copy)) g.DrawImage(src, 0, 0, src.Width, src.Height);
            StoreTemplateCached(cacheKey, copy);
            return copy;
        }
    }

    private static Bitmap ScaleBitmap(Bitmap src, double scale)
    {
        if (Math.Abs(scale - 1.0) < 0.001) return src;
        int nw = Math.Max(1, (int)Math.Round(src.Width * scale));
        int nh = Math.Max(1, (int)Math.Round(src.Height * scale));
        var dst = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(dst))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(src, 0, 0, nw, nh);
        }
        return dst;
    }

    private sealed class GrayImage
    {
        public int W;
        public int H;
        public byte[] Pixels;
    }

    private static GrayImage BitmapToGray(Bitmap bmp)
    {
        var data = ToBgra(bmp);
        var gray = new byte[data.W * data.H];
        for (int i = 0, j = 0; i < data.Bgra.Length; i += 4, j++)
            gray[j] = (byte)((data.Bgra[i] * 114 + data.Bgra[i + 1] * 587 + data.Bgra[i + 2] * 299) / 1000);
        return new GrayImage { W = data.W, H = data.H, Pixels = gray };
    }

    private static void Integral(GrayImage img, out long[] sum, out long[] sum2)
    {
        int w = img.W + 1, h = img.H + 1;
        sum = new long[w * h];
        sum2 = new long[w * h];
        for (int y = 1; y < h; y++)
        {
            long rowSum = 0, rowSum2 = 0;
            int src = (y - 1) * img.W;
            for (int x = 1; x < w; x++)
            {
                int v = img.Pixels[src + x - 1];
                rowSum += v;
                rowSum2 += (long)v * v;
                sum[y * w + x] = sum[(y - 1) * w + x] + rowSum;
                sum2[y * w + x] = sum2[(y - 1) * w + x] + rowSum2;
            }
        }
    }

    private static long RectSum(long[] integral, int w, int x, int y, int rw, int rh)
    {
        int x2 = x + rw, y2 = y + rh;
        return integral[y2 * w + x2] - integral[y * w + x2] - integral[y2 * w + x] + integral[y * w + x];
    }

    private sealed class Candidate
    {
        public int X;
        public int Y;
        public double Score;
        public double Scale;
    }

    private static double ColorSimilarity(ImageData img, Rectangle region, Bitmap tpl, int x, int y)
    {
        var t = ToBgra(tpl);
        long diff = 0; long n = 0;
        for (int ty = 0; ty < t.H; ty++)
        {
            int ci = ((region.Y + y + ty) * img.W + (region.X + x)) * 4;
            int ti = ty * t.W * 4;
            for (int tx = 0; tx < t.W; tx++)
            {
                diff += Math.Abs(img.Bgra[ci] - t.Bgra[ti]);
                diff += Math.Abs(img.Bgra[ci + 1] - t.Bgra[ti + 1]);
                diff += Math.Abs(img.Bgra[ci + 2] - t.Bgra[ti + 2]);
                n += 3; ci += 4; ti += 4;
            }
        }
        if (n == 0) return 0;
        return 1.0 - (double)diff / (n * 255.0);
    }

    private static double NccAt(GrayImage img, GrayImage tpl, int x, int y, double meanT, double varT)
    {
        long sumI = 0, sumI2 = 0, sumIT = 0;
        int tw = tpl.W, th = tpl.H;
        for (int ty = 0; ty < th; ty++)
        {
            int si = (y + ty) * img.W + x;
            int ti = ty * tw;
            for (int tx = 0; tx < tw; tx++)
            {
                int iv = img.Pixels[si + tx];
                int tv = tpl.Pixels[ti + tx];
                sumI += iv;
                sumI2 += (long)iv * iv;
                sumIT += (long)iv * tv;
            }
        }
        int n = tw * th;
        double meanI = (double)sumI / n;
        double varI = (double)sumI2 / n - meanI * meanI;
        if (varI <= 1e-6 || varT <= 1e-6) return 0;
        double cov = (double)sumIT / n - meanI * meanT;
        return cov / Math.Sqrt(varI * varT);
    }

    private static List<Candidate> MatchPass(GrayImage img, GrayImage tpl, double threshold, int maxResults)
    {
        var results = new List<Candidate>();
        if (tpl.W > img.W || tpl.H > img.H) return results;
        long[] sum, sum2;
        Integral(img, out sum, out sum2);
        int iw = img.W + 1;
        int n = tpl.W * tpl.H;
        double sumT = 0, sumT2 = 0;
        foreach (byte v in tpl.Pixels) { sumT += v; sumT2 += (long)v * v; }
        double meanT = sumT / n;
        double varT = sumT2 / n - meanT * meanT;
        if (varT <= 1e-6) return results;
        var candidates = new List<Candidate>();
        for (int y = 0; y <= img.H - tpl.H; y++)
        {
            for (int x = 0; x <= img.W - tpl.W; x++)
            {
                long s = RectSum(sum, iw, x, y, tpl.W, tpl.H);
                long s2 = RectSum(sum2, iw, x, y, tpl.W, tpl.H);
                double meanI = (double)s / n;
                double varI = (double)s2 / n - meanI * meanI;
                if (varI <= 1e-6) continue;
                long sit = 0;
                for (int ty = 0; ty < tpl.H; ty++)
                {
                    int si = (y + ty) * img.W + x;
                    int ti = ty * tpl.W;
                    for (int tx = 0; tx < tpl.W; tx++) sit += (long)img.Pixels[si + tx] * tpl.Pixels[ti + tx];
                }
                double cov = (double)sit / n - meanI * meanT;
                double score = cov / Math.Sqrt(varI * varT);
                if (score >= threshold - 0.12)
                    candidates.Add(new Candidate { X = x, Y = y, Score = score, Scale = 1.0 });
            }
        }
        candidates.Sort((a, b) => b.Score.CompareTo(a.Score));
        int added = 0;
        foreach (var c in candidates)
        {
            bool overlap = false;
            foreach (var r in results)
            {
                if (Math.Abs(r.X - c.X) < Math.Max(2, tpl.W / 3) && Math.Abs(r.Y - c.Y) < Math.Max(2, tpl.H / 3)) { overlap = true; break; }
            }
            if (overlap) continue;
            results.Add(c);
            added++;
            if (added >= Math.Max(1, maxResults)) break;
        }
        return results;
    }

    private static readonly Dictionary<string, ImageData> SourceImageCache = new Dictionary<string, ImageData>();
    private static readonly Dictionary<string, long> SourceImageBytes = new Dictionary<string, long>();
    private static readonly Queue<string> SourceImageOrder = new Queue<string>();
    private static long _totalSourceImageBytes = 0;
    private const int MaxSourceImageCount = 6;
    private const long MaxSourceImageBudgetBytes = 128L * 1024L * 1024L;

    private static ImageData DecodeBitmapToImageData(Bitmap src)
    {
        var copy = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
        try
        {
            using (var g = Graphics.FromImage(copy)) g.DrawImage(src, 0, 0, src.Width, src.Height);
            return ToBgra(copy);
        }
        finally { copy.Dispose(); }
    }

    private static long _nextSourceVersion;
    private static void CacheSourceImage(string key, ImageData data)
    {
        if (string.IsNullOrEmpty(key) || data == null) return;
        long bytes = (data.Bgra != null ? data.Bgra.LongLength : 0L) + 2L * key.Length;
        if (bytes > MaxSourceImageBudgetBytes) throw new Exception("source image exceeds byte budget");
        data.SourceVersion = ++_nextSourceVersion;
        long oldBytes;
        if (SourceImageBytes.TryGetValue(key, out oldBytes))
        {
            _totalSourceImageBytes = Math.Max(0L, _totalSourceImageBytes - oldBytes);
            SourceImageBytes.Remove(key);
        }
        QueueNewest(SourceImageOrder, key);
        SourceImageCache[key] = data;
        SourceImageBytes[key] = bytes;
        _totalSourceImageBytes += bytes;
        while (SourceImageOrder.Count > 0 && !SourceImageCache.ContainsKey(SourceImageOrder.Peek()))
            SourceImageOrder.Dequeue();
        while (SourceImageCache.Count > MaxSourceImageCount || _totalSourceImageBytes > MaxSourceImageBudgetBytes)
        {
            if (SourceImageOrder.Count == 0) break;
            string old = SourceImageOrder.Dequeue();
            SourceImageCache.Remove(old);
            long b;
            if (SourceImageBytes.TryGetValue(old, out b))
            {
                _totalSourceImageBytes = Math.Max(0L, _totalSourceImageBytes - b);
                SourceImageBytes.Remove(old);
            }
        }
    }

    private static int ClearSourceImageCache()
    {
        int count = SourceImageCache.Count;
        SourceImageCache.Clear();
        SourceImageBytes.Clear();
        SourceImageOrder.Clear();
        _totalSourceImageBytes = 0;
        return count;
    }

    private static Dictionary<string, object> RegisterImage(Dictionary<string, object> p)
    {
        string key = GetString(p, "key").Trim();
        if (key.Length == 0) key = GetString(p, "sourceKey").Trim();
        if (key.Length == 0) throw new Exception("register_image 缺少 key");
        string pathStr = GetString(p, "path").Trim();
        string b64 = GetString(p, "image");
        ImageData data = null;
        if (pathStr.Length > 0)
        {
            if (!File.Exists(pathStr)) throw new Exception("图像文件不存在: " + pathStr);
            byte[] fileBytes = File.ReadAllBytes(pathStr);
            using (var ms = new MemoryStream(fileBytes))
            using (var src = new Bitmap(ms))
                data = DecodeBitmapToImageData(src);
        }
        else if (!string.IsNullOrEmpty(b64))
        {
            byte[] bytes = Convert.FromBase64String(b64);
            using (var ms = new MemoryStream(bytes))
            using (var src = new Bitmap(ms))
                data = DecodeBitmapToImageData(src);
        }
        else if (SourceImageCache.ContainsKey(key))
        {
            data = SourceImageCache[key];
            return Ok("ok", true, "key", key, "width", data.W, "height", data.H, "cached", true);
        }
        else
        {
            throw new Exception("register_image 需要 path 或 image");
        }
        CacheSourceImage(key, data);
        return Ok("ok", true, "key", key, "width", data.W, "height", data.H, "cached", false);
    }

    private static ImageData ResolveSourceImageData(Dictionary<string, object> p)
    {
        string sourceKey = GetString(p, "sourceKey").Trim();
        string sourcePath = GetString(p, "sourcePath").Trim();
        string sourceImage = GetString(p, "sourceImage");
        if (sourceKey.Length > 0 && string.IsNullOrEmpty(sourceImage) && sourcePath.Length == 0)
        {
            if (SourceImageCache.ContainsKey(sourceKey)) return SourceImageCache[sourceKey];
            throw new Exception("source_not_cached");
        }
        if (sourcePath.Length > 0)
        {
            string k = sourceKey.Length > 0 ? sourceKey : ("path:" + sourcePath);
            if (SourceImageCache.ContainsKey(k)) return SourceImageCache[k];
            if (!File.Exists(sourcePath)) throw new Exception("源图像文件不存在: " + sourcePath);
            byte[] fileBytes = File.ReadAllBytes(sourcePath);
            using (var ms = new MemoryStream(fileBytes))
            using (var src = new Bitmap(ms))
            {
                var data = DecodeBitmapToImageData(src);
                CacheSourceImage(k, data);
                return data;
            }
        }
        if (!string.IsNullOrEmpty(sourceImage))
        {
            if (sourceKey.Length > 0 && SourceImageCache.ContainsKey(sourceKey)) return SourceImageCache[sourceKey];
            byte[] bytes = Convert.FromBase64String(sourceImage);
            using (var ms = new MemoryStream(bytes))
            using (var src = new Bitmap(ms))
            {
                var data = DecodeBitmapToImageData(src);
                if (sourceKey.Length > 0) CacheSourceImage(sourceKey, data);
                return data;
            }
        }
        return GetCaptureBgra(GetInt(p, "captureId", 0));
    }

    private static Bitmap GetMaskForParams(Dictionary<string, object> p)
    {
        string key = GetString(p, "maskKey").Trim();
        string b64 = GetString(p, "mask");
        if (string.IsNullOrEmpty(b64) && key.Length == 0) return null;
        string cacheKey = key.Length > 0 ? ("mask:" + key) : ("mask:" + b64);
        if (string.IsNullOrEmpty(b64))
        {
            lock (TemplateLock)
            {
                if (TemplateCache.ContainsKey(cacheKey)) return TemplateCache[cacheKey];
            }
            throw new Exception("mask_not_cached");
        }
        lock (TemplateLock)
        {
            if (TemplateCache.ContainsKey(cacheKey)) return TemplateCache[cacheKey];
        }
        byte[] bytes = Convert.FromBase64String(b64);
        using (var ms = new MemoryStream(bytes))
        using (var src = new Bitmap(ms))
        {
            var copy = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(copy)) g.DrawImage(src, 0, 0, src.Width, src.Height);
            StoreTemplateCached(cacheKey, copy);
            return copy;
        }
    }

    private static Bitmap ScaleMaskNearest(Bitmap src, int nw, int nh)
    {
        if (src.Width == nw && src.Height == nh) return src;
        var dst = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(dst))
        {
            g.InterpolationMode = InterpolationMode.NearestNeighbor;
            g.PixelOffsetMode = PixelOffsetMode.Half;
            g.DrawImage(src, 0, 0, nw, nh);
        }
        return dst;
    }

    private static byte[] BitmapToMaskBytes(Bitmap bmp)
    {
        var data = ToBgra(bmp);
        var mask = new byte[data.W * data.H];
        for (int i = 0, j = 0; i < data.Bgra.Length; i += 4, j++)
        {
            int lum = (data.Bgra[i] * 114 + data.Bgra[i + 1] * 587 + data.Bgra[i + 2] * 299) / 1000;
            int alpha = data.Bgra[i + 3];
            mask[j] = (alpha >= 128 && lum >= 128) ? (byte)1 : (byte)0;
        }
        return mask;
    }

    private static byte[] DownsampleMask(byte[] mask, int w, int h, int factor, out int nw, out int nh)
    {
        nw = Math.Max(1, w / factor);
        nh = Math.Max(1, h / factor);
        var dst = new byte[nw * nh];
        for (int y = 0; y < nh; y++)
        {
            for (int x = 0; x < nw; x++)
            {
                int active = 0, total = 0;
                for (int dy = 0; dy < factor; dy++)
                {
                    int sy = y * factor + dy;
                    if (sy >= h) continue;
                    for (int dx = 0; dx < factor; dx++)
                    {
                        int sx = x * factor + dx;
                        if (sx >= w) continue;
                        total++;
                        if (mask[sy * w + sx] != 0) active++;
                    }
                }
                dst[y * nw + x] = (total > 0 && active * 2 >= total) ? (byte)1 : (byte)0;
            }
        }
        return dst;
    }

    private static double ColorSimilarityMasked(ImageData img, Rectangle region, Bitmap tpl, byte[] mask, int x, int y)
    {
        if (mask == null) return ColorSimilarity(img, region, tpl, x, y);
        var t = ToBgra(tpl);
        long diff = 0; long n = 0;
        for (int ty = 0; ty < t.H; ty++)
        {
            int ci = ((region.Y + y + ty) * img.W + (region.X + x)) * 4;
            int ti = ty * t.W * 4;
            int mi = ty * t.W;
            for (int tx = 0; tx < t.W; tx++)
            {
                if (mask[mi + tx] != 0)
                {
                    diff += Math.Abs(img.Bgra[ci] - t.Bgra[ti]);
                    diff += Math.Abs(img.Bgra[ci + 1] - t.Bgra[ti + 1]);
                    diff += Math.Abs(img.Bgra[ci + 2] - t.Bgra[ti + 2]);
                    n += 3;
                }
                ci += 4; ti += 4;
            }
        }
        if (n == 0) return 0;
        return 1.0 - (double)diff / (n * 255.0);
    }

    private static double NccAtMasked(GrayImage img, GrayImage tpl, byte[] mask, int x, int y, int maskCount, double meanT, double varT)
    {
        if (maskCount <= 0 || varT <= 1e-6) return 0;
        long sumI = 0, sumI2 = 0, sumIT = 0;
        int tw = tpl.W, th = tpl.H;
        for (int ty = 0; ty < th; ty++)
        {
            int si = (y + ty) * img.W + x;
            int ti = ty * tw;
            for (int tx = 0; tx < tw; tx++)
            {
                if (mask[ti + tx] == 0) continue;
                int iv = img.Pixels[si + tx];
                int tv = tpl.Pixels[ti + tx];
                sumI += iv;
                sumI2 += (long)iv * iv;
                sumIT += (long)iv * tv;
            }
        }
        double meanI = (double)sumI / maskCount;
        double varI = (double)sumI2 / maskCount - meanI * meanI;
        if (varI <= 1e-6) return 0;
        double cov = (double)sumIT / maskCount - meanI * meanT;
        return cov / Math.Sqrt(varI * varT);
    }

    private static List<Candidate> MatchPassMasked(GrayImage img, GrayImage tpl, byte[] mask, double threshold, int maxResults)
    {
        var results = new List<Candidate>();
        if (tpl.W > img.W || tpl.H > img.H) return results;
        int maskCount = 0;
        double sumT = 0, sumT2 = 0;
        for (int i = 0; i < mask.Length; i++)
        {
            if (mask[i] == 0) continue;
            int v = tpl.Pixels[i];
            maskCount++;
            sumT += v;
            sumT2 += (long)v * v;
        }
        if (maskCount < 4) return results;
        double meanT = sumT / maskCount;
        double varT = sumT2 / maskCount - meanT * meanT;
        if (varT <= 1e-6) return results;
        var candidates = new List<Candidate>();
        double keepFloor = threshold - 0.12;
        for (int y = 0; y <= img.H - tpl.H; y++)
        {
            for (int x = 0; x <= img.W - tpl.W; x++)
            {
                double score = NccAtMasked(img, tpl, mask, x, y, maskCount, meanT, varT);
                if (score >= keepFloor)
                    candidates.Add(new Candidate { X = x, Y = y, Score = score, Scale = 1.0 });
            }
        }
        candidates.Sort((a, b) => b.Score.CompareTo(a.Score));
        int added = 0;
        foreach (var c in candidates)
        {
            bool overlap = false;
            foreach (var r in results)
            {
                if (Math.Abs(r.X - c.X) < Math.Max(2, tpl.W / 3) && Math.Abs(r.Y - c.Y) < Math.Max(2, tpl.H / 3)) { overlap = true; break; }
            }
            if (overlap) continue;
            results.Add(c);
            added++;
            if (added >= Math.Max(1, maxResults)) break;
        }
        return results;
    }

    private static Dictionary<string, object> MatchTemplate(Dictionary<string, object> p)
    {
        var imgData = ResolveSourceImageData(p);
        return MatchTemplateData(imgData, p);
    }

    private static Bitmap ResolveTemplateBitmap(Dictionary<string, object> p, out bool ownsBitmap)
    {
        int tplCapId = GetInt(p, "templateCaptureId", 0);
        if (tplCapId > 0)
        {
            var capParams = new Dictionary<string, object> { { "captureId", tplCapId } };
            Bitmap capBmp = GetCapture(capParams);
            string tplRegStr = GetString(p, "templateRegion").Trim();
            Rectangle rect = new Rectangle(0, 0, capBmp.Width, capBmp.Height);
            if (tplRegStr.Length > 0)
            {
                var regParams = new Dictionary<string, object> { { "region", tplRegStr } };
                rect = RegionOf(regParams, capBmp.Width, capBmp.Height);
            }
            ownsBitmap = true;
            return capBmp.Clone(rect, PixelFormat.Format32bppArgb);
        }
        ownsBitmap = false;
        return GetTemplateForParams(p);
    }

}
