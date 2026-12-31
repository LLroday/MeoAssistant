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
    /* ───────────────────── 2D FFT Masked NCC + Sobel + AutoMask (Tier 0 High-Perf) ───────────────────── */

    private static int NextPow2(int v)
    {
        int n = 1;
        while (n < v) n <<= 1;
        return n;
    }

    private static void Fft1D(double[] re, double[] im, int offset, int stride, int n, bool inverse)
    {
        int j = 0;
        for (int i = 1; i < n; i++)
        {
            int bit = n >> 1;
            while ((j & bit) != 0) { j ^= bit; bit >>= 1; }
            j ^= bit;
            if (i < j)
            {
                int idxI = offset + i * stride;
                int idxJ = offset + j * stride;
                double tr = re[idxI]; re[idxI] = re[idxJ]; re[idxJ] = tr;
                double ti = im[idxI]; im[idxI] = im[idxJ]; im[idxJ] = ti;
            }
        }
        double dir = inverse ? 2.0 * Math.PI : -2.0 * Math.PI;
        for (int len = 2; len <= n; len <<= 1)
        {
            double ang = dir / len;
            double wlenRe = Math.Cos(ang);
            double wlenIm = Math.Sin(ang);
            int half = len >> 1;
            for (int i = 0; i < n; i += len)
            {
                double wRe = 1.0, wIm = 0.0;
                for (int k = 0; k < half; k++)
                {
                    int u = offset + (i + k) * stride;
                    int v = offset + (i + k + half) * stride;
                    double vr = re[v] * wRe - im[v] * wIm;
                    double vi = re[v] * wIm + im[v] * wRe;
                    double ur = re[u];
                    double ui = im[u];
                    re[u] = ur + vr; im[u] = ui + vi;
                    re[v] = ur - vr; im[v] = ui - vi;
                    double nRe = wRe * wlenRe - wIm * wlenIm;
                    wIm = wRe * wlenIm + wIm * wlenRe;
                    wRe = nRe;
                }
            }
        }
        if (inverse)
        {
            double invN = 1.0 / n;
            for (int i = 0; i < n; i++)
            {
                int idx = offset + i * stride;
                re[idx] *= invN;
                im[idx] *= invN;
            }
        }
    }

    private static void Fft2D(double[] re, double[] im, int w, int h, bool inverse)
    {
        Parallel.For(0, h, y => Fft1D(re, im, y * w, 1, w, inverse));
        Parallel.For(0, w, x => Fft1D(re, im, x, w, h, inverse));
    }

    private sealed class CachedFftSource
    {
        public int W;
        public int H;
        public int Pw;
        public int Ph;
        public double[] IRe;
        public double[] IIm;
        public double[] I2Re;
        public double[] I2Im;
    }

    private static readonly Dictionary<string, CachedFftSource> SourceFftCache = new Dictionary<string, CachedFftSource>();
    private static readonly Dictionary<string, long> SourceFftBytes = new Dictionary<string, long>();
    private static readonly Queue<string> SourceFftOrder = new Queue<string>();
    private static long _totalSourceFftBytes = 0;
    private const int MaxSourceFftCount = 2;
    private const long MaxSourceFftBudgetBytes = 256L * 1024L * 1024L;

    private static int ClearSourceFftCache()
    {
        int count = SourceFftCache.Count;
        SourceFftCache.Clear();
        SourceFftBytes.Clear();
        SourceFftOrder.Clear();
        _totalSourceFftBytes = 0;
        return count;
    }

    private static CachedFftSource GetOrBuildFftSource(GrayImage img, string cacheKey)
    {
        if (!string.IsNullOrEmpty(cacheKey) && SourceFftCache.ContainsKey(cacheKey))
        {
            var cached = SourceFftCache[cacheKey];
            if (cached.W == img.W && cached.H == img.H) return cached;
        }
        int pw = NextPow2(img.W);
        int ph = NextPow2(img.H);
        long entryBytes = checked((long)pw * ph * 4L * sizeof(double));
        if (entryBytes > MaxSourceFftBudgetBytes)
            throw new Exception("FFT exceeds byte budget; reduce the region or use useFft: false");
        int total = checked(pw * ph);
        var iRe = new double[total];
        var iIm = new double[total];
        var i2Re = new double[total];
        var i2Im = new double[total];
        Parallel.For(0, img.H, y =>
        {
            int srcRow = y * img.W;
            int dstRow = y * pw;
            for (int x = 0; x < img.W; x++)
            {
                double v = img.Pixels[srcRow + x];
                iRe[dstRow + x] = v;
                i2Re[dstRow + x] = v * v;
            }
        });
        Fft2D(iRe, iIm, pw, ph, false);
        Fft2D(i2Re, i2Im, pw, ph, false);
        var entry = new CachedFftSource { W = img.W, H = img.H, Pw = pw, Ph = ph, IRe = iRe, IIm = iIm, I2Re = i2Re, I2Im = i2Im };
        if (!string.IsNullOrEmpty(cacheKey))
        {
            long oldBytes;
            if (SourceFftBytes.TryGetValue(cacheKey, out oldBytes))
            {
                _totalSourceFftBytes = Math.Max(0L, _totalSourceFftBytes - oldBytes);
                SourceFftBytes.Remove(cacheKey);
            }
            QueueNewest(SourceFftOrder, cacheKey);
            SourceFftCache[cacheKey] = entry;
            SourceFftBytes[cacheKey] = entryBytes;
            _totalSourceFftBytes += entryBytes;
            while (SourceFftOrder.Count > 0 && !SourceFftCache.ContainsKey(SourceFftOrder.Peek()))
                SourceFftOrder.Dequeue();
            while (SourceFftCache.Count > MaxSourceFftCount || _totalSourceFftBytes > MaxSourceFftBudgetBytes)
            {
                if (SourceFftOrder.Count == 0) break;
                string old = SourceFftOrder.Dequeue();
                SourceFftCache.Remove(old);
                long b;
                if (SourceFftBytes.TryGetValue(old, out b))
                {
                    _totalSourceFftBytes = Math.Max(0L, _totalSourceFftBytes - b);
                    SourceFftBytes.Remove(old);
                }
            }
        }
        return entry;
    }

    private static byte[] ToSobelGradient(byte[] gray, int w, int h)
    {
        var grad = new byte[w * h];
        if (w < 3 || h < 3) return grad;
        Parallel.For(1, h - 1, y =>
        {
            int r0 = (y - 1) * w;
            int r1 = y * w;
            int r2 = (y + 1) * w;
            for (int x = 1; x < w - 1; x++)
            {
                int gx = -gray[r0 + x - 1] + gray[r0 + x + 1]
                         - 2 * gray[r1 + x - 1] + 2 * gray[r1 + x + 1]
                         - gray[r2 + x - 1] + gray[r2 + x + 1];
                int gy = -gray[r0 + x - 1] - 2 * gray[r0 + x] - gray[r0 + x + 1]
                         + gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1];
                int mag = (int)Math.Sqrt((double)(gx * gx + gy * gy)) >> 1;
                if (mag > 255) mag = 255;
                grad[r1 + x] = (byte)mag;
            }
        });
        return grad;
    }

    private static GrayImage ExtractFeatureImage(ImageData img, Rectangle region, string feature)
    {
        var gray = ToGray(img, region);
        if (feature == "gradient")
            return new GrayImage { W = region.Width, H = region.Height, Pixels = ToSobelGradient(gray, region.Width, region.Height) };
        return new GrayImage { W = region.Width, H = region.Height, Pixels = gray };
    }

    private static GrayImage BitmapToFeatureGray(Bitmap bmp, string feature)
    {
        var g = BitmapToGray(bmp);
        if (feature == "gradient")
            return new GrayImage { W = g.W, H = g.H, Pixels = ToSobelGradient(g.Pixels, g.W, g.H) };
        return g;
    }

    private static byte[] BuildAutoMask(Bitmap tplBmp, Dictionary<string, object> cfg)
    {
        var data = ToBgra(tplBmp);
        int w = data.W, h = data.H;
        double cx = (w - 1) * 0.5;
        double cy = (h - 1) * 0.5;
        double minDim = Math.Min(w, h);
        double innerRatio = GetDouble(cfg, "ringInnerRatio", 0.0);
        double outerRatio = GetDouble(cfg, "ringOuterRatio", 0.0);
        bool excludeBright = GetBool(cfg, "excludeBright", true);
        bool excludeGold = GetBool(cfg, "excludeGold", true);
        bool excludeDarkFog = GetBool(cfg, "excludeDarkFog", true);

        double innerR2 = innerRatio > 0 ? (minDim * innerRatio) * (minDim * innerRatio) : -1.0;
        double outerR2 = outerRatio > 0 ? (minDim * outerRatio) * (minDim * outerRatio) : double.MaxValue;

        var ring = new byte[w * h];
        var bad = new byte[w * h];
        int ringCount = 0;

        for (int y = 0; y < h; y++)
        {
            int row = y * w;
            double dy = y - cy;
            for (int x = 0; x < w; x++)
            {
                double dx = x - cx;
                double d2 = dx * dx + dy * dy;
                if (d2 >= innerR2 && d2 <= outerR2)
                {
                    ring[row + x] = 1;
                    ringCount++;
                }
                int bi = (row + x) * 4;
                byte b = data.Bgra[bi], g = data.Bgra[bi + 1], r = data.Bgra[bi + 2];
                int minC = Math.Min(r, Math.Min(g, b));
                int maxC = Math.Max(r, Math.Max(g, b));
                bool isGlyph = (excludeBright && minC > 212)
                    || (excludeGold && r > 212 && g > 158 && b < 140);
                bool isFog = excludeDarkFog && maxC < 58 && (maxC - minC) <= 24;
                if (isGlyph || isFog) bad[row + x] = 1;
            }
        }

        // Dilate bad glyphs by 2px so bright marker anti-aliasing halos don't leak into NCC
        var clean = new byte[w * h];
        int active = 0;
        for (int y = 0; y < h; y++)
        {
            int row = y * w;
            for (int x = 0; x < w; x++)
            {
                if (ring[row + x] == 0) continue;
                bool blocked = false;
                for (int ky = Math.Max(0, y - 2); ky <= Math.Min(h - 1, y + 2) && !blocked; ky++)
                {
                    int kr = ky * w;
                    for (int kx = Math.Max(0, x - 2); kx <= Math.Min(w - 1, x + 2); kx++)
                    {
                        if (bad[kr + kx] != 0) { blocked = true; break; }
                    }
                }
                if (!blocked) { clean[row + x] = 1; active++; }
            }
        }
        if (ringCount > 0 && active < (int)(ringCount * 0.18)) return ring;
        return clean;
    }

    private static List<Candidate> MatchPassFft(
        GrayImage img,
        GrayImage tpl,
        byte[] mask,
        double threshold,
        int maxResults,
        int minPeakDist,
        string sourceFftKey,
        out double secondDistinctScore)
    {
        secondDistinctScore = 0.0;
        var results = new List<Candidate>();
        if (tpl.W > img.W || tpl.H > img.H) return results;

        int tw = tpl.W, th = tpl.H;
        int maskCount = 0;
        double sumT = 0;
        for (int i = 0; i < tw * th; i++)
        {
            if (mask != null && mask[i] == 0) continue;
            maskCount++;
            sumT += tpl.Pixels[i];
        }
        if (maskCount < 4) return results;
        double meanT = sumT / maskCount;
        double varTSum = 0;
        for (int i = 0; i < tw * th; i++)
        {
            if (mask != null && mask[i] == 0) continue;
            double d = tpl.Pixels[i] - meanT;
            varTSum += d * d;
        }
        if (varTSum <= 1e-4) return results;

        var srcFft = GetOrBuildFftSource(img, sourceFftKey);
        int pw = srcFft.Pw, ph = srcFft.Ph;
        int total = pw * ph;

        var t0Re = new double[total];
        var t0Im = new double[total];
        var mRe = new double[total];
        var mIm = new double[total];
        for (int y = 0; y < th; y++)
        {
            int sr = y * tw;
            int dr = y * pw;
            for (int x = 0; x < tw; x++)
            {
                if (mask != null && mask[sr + x] == 0) continue;
                t0Re[dr + x] = tpl.Pixels[sr + x] - meanT;
                mRe[dr + x] = 1.0;
            }
        }
        Fft2D(t0Re, t0Im, pw, ph, false);
        Fft2D(mRe, mIm, pw, ph, false);

        var cItRe = new double[total];
        var cItIm = new double[total];
        var cIRe = new double[total];
        var cIIm = new double[total];
        var cI2Re = new double[total];
        var cI2Im = new double[total];

        double[] fiRe = srcFft.IRe, fiIm = srcFft.IIm;
        double[] fi2Re = srcFft.I2Re, fi2Im = srcFft.I2Im;

        Parallel.For(0, ph, y =>
        {
            int row = y * pw;
            for (int x = 0; x < pw; x++)
            {
                int i = row + x;
                double ir = fiRe[i], ii = fiIm[i];
                double i2r = fi2Re[i], i2i = fi2Im[i];
                double tr = t0Re[i], ti = t0Im[i];
                double mr = mRe[i], mi = mIm[i];
                // FI * conj(FT0)
                cItRe[i] = ir * tr + ii * ti;
                cItIm[i] = ii * tr - ir * ti;
                // FI * conj(FM)
                cIRe[i] = ir * mr + ii * mi;
                cIIm[i] = ii * mr - ir * mi;
                // FI2 * conj(FM)
                cI2Re[i] = i2r * mr + i2i * mi;
                cI2Im[i] = i2i * mr - i2r * mi;
            }
        });

        Fft2D(cItRe, cItIm, pw, ph, true);
        Fft2D(cIRe, cIIm, pw, ph, true);
        Fft2D(cI2Re, cI2Im, pw, ph, true);

        int validW = img.W - tw + 1;
        int validH = img.H - th + 1;
        double invMask = 1.0 / maskCount;
        double keepFloor = Math.Max(0.25, threshold - 0.15);

        // Collect per-row top candidates in parallel to avoid contention
        var rowPeaks = new List<Candidate>[validH];
        Parallel.For(0, validH, y =>
        {
            int row = y * pw;
            List<Candidate> local = null;
            for (int x = 0; x < validW; x++)
            {
                int idx = row + x;
                double sI = cIRe[idx];
                double sI2 = cI2Re[idx];
                double varISum = sI2 - sI * sI * invMask;
                if (varISum <= 1e-2) continue;
                double score = cItRe[idx] / Math.Sqrt(varISum * varTSum);
                if (score > 1.0) score = 1.0;
                else if (score < -1.0) score = -1.0;
                if (score >= keepFloor)
                {
                    if (local == null) local = new List<Candidate>();
                    local.Add(new Candidate { X = x, Y = y, Score = score, Scale = 1.0 });
                }
            }
            if (local != null && local.Count > 32)
            {
                local.Sort((a, b) => b.Score.CompareTo(a.Score));
                local.RemoveRange(32, local.Count - 32);
            }
            rowPeaks[y] = local;
        });

        var candidates = new List<Candidate>();
        for (int y = 0; y < validH; y++)
            if (rowPeaks[y] != null) candidates.AddRange(rowPeaks[y]);
        candidates.Sort((a, b) => b.Score.CompareTo(a.Score));

        int dist = Math.Max(2, minPeakDist);
        int dist2 = dist * dist;
        Candidate top1 = null;
        foreach (var c in candidates)
        {
            if (top1 == null)
            {
                top1 = c;
                if (c.Score >= threshold) results.Add(c);
                continue;
            }
            int ddx = c.X - top1.X, ddy = c.Y - top1.Y;
            if (secondDistinctScore == 0.0 && (ddx * ddx + ddy * ddy) >= dist2)
            {
                secondDistinctScore = c.Score;
            }
            if (c.Score < threshold || results.Count >= Math.Max(1, maxResults)) continue;
            bool overlap = false;
            foreach (var r in results)
            {
                int rx = r.X - c.X, ry = r.Y - c.Y;
                if (rx * rx + ry * ry < dist2) { overlap = true; break; }
            }
            if (!overlap) results.Add(c);
        }
        return results;
    }

    private static Dictionary<string, object> MatchTemplateData(ImageData imgData, Dictionary<string, object> p)
    {
        var region = RegionOf(p, imgData.W, imgData.H);
        bool ownsTpl = false;
        Bitmap tpl = ResolveTemplateBitmap(p, out ownsTpl);
        Bitmap maskBmp = GetMaskForParams(p);
        double threshold = GetDouble(p, "threshold", 0.8);
        bool grayscale = GetBool(p, "grayscale", false);
        string feature = GetString(p, "feature").Trim().ToLowerInvariant();
        if (feature.Length == 0) feature = grayscale ? "gray" : "color";
        if (feature == "gradient") grayscale = true;
        int maxResults = Math.Max(1, Math.Min(GetInt(p, "maxResults", 1), 20));
        int minPeakDistance = GetInt(p, "minPeakDistance", 0);
        string sourceKey = GetString(p, "sourceKey").Trim();

        Dictionary<string, object> autoMaskCfg = null;
        if (p != null && p.ContainsKey("autoMask") && p["autoMask"] != null)
        {
            if (p["autoMask"] is Dictionary<string, object>) autoMaskCfg = (Dictionary<string, object>)p["autoMask"];
            else if (GetBool(p, "autoMask", false)) autoMaskCfg = new Dictionary<string, object>();
        }

        string scaleText = GetString(p, "scales");
        if (scaleText.Length == 0) scaleText = "1.0";
        var scaleSet = new SortedSet<double>(Comparer<double>.Create((a, b) => b.CompareTo(a)));
        foreach (var part in scaleText.Split(new[] { ',', ';', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
        {
            double s;
            if (double.TryParse(part, out s) && s > 0.05 && s <= 4) scaleSet.Add(s);
        }
        if (scaleSet.Count == 0) scaleSet.Add(1.0);

        var all = new List<Candidate>();
        double bestDistinctSecond = 0.0;
        var fullImg = ExtractFeatureImage(imgData, region, feature);
        string fftCacheKey = (imgData.SourceVersion > 0 && sourceKey.Length > 0 && region.X == 0 && region.Y == 0 && region.Width == imgData.W && region.Height == imgData.H)
            ? (imgData.SourceVersion.ToString() + ":" + feature)
            : "";

        try
        {
            foreach (double scale in scaleSet)
            {
                Bitmap scaled = ScaleBitmap(tpl, scale);
                Bitmap scaledMaskBmp = maskBmp != null ? ScaleMaskNearest(maskBmp, scaled.Width, scaled.Height) : null;
                try
                {
                    if (scaled.Width > region.Width || scaled.Height > region.Height) continue;
                    var tplFeat = BitmapToFeatureGray(scaled, feature);
                    byte[] maskBytes = scaledMaskBmp != null ? BitmapToMaskBytes(scaledMaskBmp) : null;
                    if (autoMaskCfg != null)
                    {
                        byte[] autoBytes = BuildAutoMask(scaled, autoMaskCfg);
                        if (maskBytes == null) maskBytes = autoBytes;
                        else
                        {
                            for (int i = 0; i < maskBytes.Length && i < autoBytes.Length; i++)
                                maskBytes[i] = (maskBytes[i] != 0 && autoBytes[i] != 0) ? (byte)1 : (byte)0;
                        }
                    }

                    int peakDist = minPeakDistance > 0 ? minPeakDistance : Math.Max(4, Math.Min(scaled.Width, scaled.Height) / 2);
                    bool useFft = p != null && p.ContainsKey("useFft")
                        ? GetBool(p, "useFft", true)
                        : ((maskBytes != null && (long)region.Width * region.Height >= 4096)
                           || (feature == "gradient" && (long)region.Width * region.Height >= 16384)
                           || (sourceKey.Length > 0 && (long)region.Width * region.Height >= 4096));

                    var refined = new List<Candidate>();
                    if (useFft)
                    {
                        double secScore;
                        var fftHits = MatchPassFft(fullImg, tplFeat, maskBytes, threshold, maxResults, peakDist, fftCacheKey, out secScore);
                        if (secScore > bestDistinctSecond) bestDistinctSecond = secScore;
                        foreach (var c in fftHits)
                        {
                            double sc = c.Score;
                            if (!grayscale && feature == "color")
                            {
                                double color = ColorSimilarityMasked(imgData, region, scaled, maskBytes, c.X, c.Y);
                                sc = sc * 0.75 + color * 0.25;
                            }
                            if (sc >= threshold)
                                refined.Add(new Candidate { X = c.X, Y = c.Y, Score = sc, Scale = scale });
                        }
                        refined.Sort((a, b) => b.Score.CompareTo(a.Score));
                    }
                    else
                    {
                        int factor = Math.Min(scaled.Width, scaled.Height) >= 12 ? 4 : 2;
                        if (region.Width < 80 || region.Height < 80) factor = 1;
                        double coarseThreshold = Math.Max(0.45, threshold - 0.15);
                        var coarseCandidates = new List<Candidate>();
                        if (factor > 1)
                        {
                            int cw, ch, tw, th;
                            var coarseImg = DownsampleGray(fullImg.Pixels, fullImg.W, fullImg.H, factor, out cw, out ch);
                            var coarseTpl = DownsampleGray(tplFeat.Pixels, tplFeat.W, tplFeat.H, factor, out tw, out th);
                            var ci = new GrayImage { W = cw, H = ch, Pixels = coarseImg };
                            var ct = new GrayImage { W = tw, H = th, Pixels = coarseTpl };
                            if (maskBytes != null)
                            {
                                int mw, mh;
                                var coarseMask = DownsampleMask(maskBytes, tplFeat.W, tplFeat.H, factor, out mw, out mh);
                                coarseCandidates = MatchPassMasked(ci, ct, coarseMask, coarseThreshold, Math.Min(24, maxResults * 6));
                            }
                            else
                            {
                                coarseCandidates = MatchPass(ci, ct, coarseThreshold, Math.Min(24, maxResults * 6));
                            }
                        }
                        if (coarseCandidates.Count == 0)
                        {
                            if ((long)region.Width * region.Height <= 400000 && (long)tplFeat.W * tplFeat.H <= 4000)
                            {
                                refined = maskBytes != null
                                    ? MatchPassMasked(fullImg, tplFeat, maskBytes, threshold, maxResults)
                                    : MatchPass(fullImg, tplFeat, threshold, maxResults);
                            }
                        }
                        else
                        {
                            int maskCount = 0;
                            double sumT = 0, sumT2 = 0;
                            if (maskBytes != null)
                            {
                                for (int i = 0; i < maskBytes.Length; i++)
                                {
                                    if (maskBytes[i] == 0) continue;
                                    byte v = tplFeat.Pixels[i];
                                    maskCount++; sumT += v; sumT2 += (long)v * v;
                                }
                            }
                            else
                            {
                                maskCount = tplFeat.Pixels.Length;
                                foreach (byte v in tplFeat.Pixels) { sumT += v; sumT2 += (long)v * v; }
                            }
                            double meanT = maskCount > 0 ? sumT / maskCount : 0;
                            double varT = maskCount > 0 ? sumT2 / maskCount - meanT * meanT : 0;
                            foreach (var c in coarseCandidates)
                            {
                                int cx = c.X * factor, cy = c.Y * factor;
                                int radius = factor * 2 + 2;
                                int bestX = -1, bestY = -1;
                                double bestScore = -2;
                                if ((long)tplFeat.W * tplFeat.H > 120000) { radius = 0; }
                                int step = (long)tplFeat.W * tplFeat.H > 120000 ? Math.Max(1, factor) : 1;
                                for (int dy = -radius; dy <= radius; dy += step)
                                {
                                    for (int dx = -radius; dx <= radius; dx += step)
                                    {
                                        int x = cx + dx, y = cy + dy;
                                        if (x < 0 || y < 0 || x + tplFeat.W > fullImg.W || y + tplFeat.H > fullImg.H) continue;
                                        double score = maskBytes != null
                                            ? NccAtMasked(fullImg, tplFeat, maskBytes, x, y, maskCount, meanT, varT)
                                            : NccAt(fullImg, tplFeat, x, y, meanT, varT);
                                        if (score > bestScore) { bestScore = score; bestX = x; bestY = y; }
                                    }
                                }
                                if (bestX >= 0 && bestY >= 0 && !grayscale)
                                {
                                    double color = ColorSimilarityMasked(imgData, region, scaled, maskBytes, bestX, bestY);
                                    bestScore = bestScore * 0.75 + color * 0.25;
                                }
                                if (bestScore >= threshold)
                                    refined.Add(new Candidate { X = bestX, Y = bestY, Score = bestScore, Scale = scale });
                            }
                            refined.Sort((a, b) => b.Score.CompareTo(a.Score));
                        }
                    }

                    foreach (var c in refined)
                    {
                        bool overlap = false;
                        foreach (var a in all)
                        {
                            if (Math.Abs(a.X - c.X) < Math.Max(2, scaled.Width / 3) && Math.Abs(a.Y - c.Y) < Math.Max(2, scaled.Height / 3)) { overlap = true; break; }
                        }
                        if (overlap) continue;
                        all.Add(c);
                        if (all.Count >= maxResults) break;
                    }
                }
                finally
                {
                    if (!ReferenceEquals(scaled, tpl)) scaled.Dispose();
                    if (scaledMaskBmp != null && !ReferenceEquals(scaledMaskBmp, maskBmp)) scaledMaskBmp.Dispose();
                }
            }
            all.Sort((a, b) => b.Score.CompareTo(a.Score));
            var outAll = new List<object>();
            foreach (var m in all)
            {
                Bitmap scaled = ScaleBitmap(tpl, m.Scale);
                int tw = scaled.Width, th = scaled.Height;
                if (!ReferenceEquals(scaled, tpl)) scaled.Dispose();
                outAll.Add(Ok("x", m.X + region.X, "y", m.Y + region.Y,
                    "centerX", m.X + region.X + tw / 2, "centerY", m.Y + region.Y + th / 2,
                    "width", tw, "height", th, "score", Math.Round(m.Score, 4), "scale", m.Scale));
            }
            var best = outAll.Count > 0 ? (Dictionary<string, object>)outAll[0] : null;
            double topScore = best != null ? Convert.ToDouble(best["score"]) : 0.0;
            double secondScore = outAll.Count > 1 ? Math.Max(bestDistinctSecond, Convert.ToDouble(((Dictionary<string, object>)outAll[1])["score"])) : bestDistinctSecond;
            double margin = best != null ? Math.Round(Math.Max(0.0, topScore - secondScore), 4) : 0.0;
            return Ok(
                "found", best != null,
                "count", outAll.Count,
                "x", best != null ? best["x"] : 0,
                "y", best != null ? best["y"] : 0,
                "centerX", best != null ? best["centerX"] : 0,
                "centerY", best != null ? best["centerY"] : 0,
                "width", best != null ? best["width"] : 0,
                "height", best != null ? best["height"] : 0,
                "score", topScore,
                "margin", margin,
                "scale", best != null ? best["scale"] : 1.0,
                "backend", "builtin",
                "all", outAll
            );
        }
        finally
        {
            if (ownsTpl && tpl != null) tpl.Dispose();
        }
    }

    /* ───────────────────────── HSV Blob & PCA Heading Analysis ───────────────────────── */

    private static void RgbToHsvOpenCv(byte r, byte g, byte b, out double h180, out double s255, out double v255)
    {
        int max = Math.Max(r, Math.Max(g, b));
        int min = Math.Min(r, Math.Min(g, b));
        int delta = max - min;
        v255 = max;
        s255 = max == 0 ? 0.0 : (255.0 * delta / max);
        if (delta == 0)
        {
            h180 = 0.0;
            return;
        }
        double h;
        if (max == r) h = 60.0 * (((double)(g - b) / delta) % 6.0);
        else if (max == g) h = 60.0 * (((double)(b - r) / delta) + 2.0);
        else h = 60.0 * (((double)(r - g) / delta) + 4.0);
        if (h < 0) h += 360.0;
        h180 = h * 0.5;
    }

    private sealed class HsvBlob
    {
        public int Area;
        public double LocalCx;
        public double LocalCy;
        public int MinX;
        public int MinY;
        public int MaxX;
        public int MaxY;
        public double AngleDeg;
        public double EigenRatio;
        public double Asymmetry;
        public bool HeadingValid;
        public double DistToNear;
    }

    private static Dictionary<string, object> HsvBlobAnalyze(Dictionary<string, object> p)
    {
        var img = ResolveSourceImageData(p);
        var region = RegionOf(p, img.W, img.H);
        string space = GetString(p, "hsvSpace").Trim().ToLowerInvariant();
        if (space.Length == 0) space = "deg";
        bool isOpenCv = (space == "opencv" || space == "cv");

        double hMin = GetDouble(p, "hMin", 0);
        double hMax = GetDouble(p, "hMax", isOpenCv ? 180 : 360);
        double sMin = GetDouble(p, "sMin", 0);
        double sMax = GetDouble(p, "sMax", isOpenCv ? 255 : 100);
        double vMin = GetDouble(p, "vMin", 0);
        double vMax = GetDouble(p, "vMax", isOpenCv ? 255 : 100);

        // Normalize into OpenCV scale: H in [0, 180], S in [0, 255], V in [0, 255]
        if (!isOpenCv)
        {
            hMin = hMin * 0.5;
            hMax = hMax * 0.5;
            sMin = sMin * 2.55;
            sMax = sMax * 2.55;
            vMin = vMin * 2.55;
            vMax = vMax * 2.55;
        }
        bool hueWrap = hMin > hMax;
        int minArea = Math.Max(1, GetInt(p, "minArea", 10));
        int maxArea = Math.Max(0, GetInt(p, "maxArea", 0));
        int maxBlobs = Math.Max(1, Math.Min(100, GetInt(p, "maxBlobs", 10)));
        bool computeHeading = GetBool(p, "computeHeading", true);
        string sortBy = GetString(p, "sortBy").Trim().ToLowerInvariant();
        bool hasNear = p.ContainsKey("nearX") && p.ContainsKey("nearY") && p["nearX"] != null && p["nearY"] != null;
        double nearX = hasNear ? GetDouble(p, "nearX", region.Width * 0.5) : region.Width * 0.5;
        double nearY = hasNear ? GetDouble(p, "nearY", region.Height * 0.5) : region.Height * 0.5;

        int rw = region.Width, rh = region.Height;
        int totalPx = rw * rh;
        var mask = new byte[totalPx];
        int matchedPixels = 0;

        for (int y = 0; y < rh; y++)
        {
            int srcRow = ((region.Y + y) * img.W + region.X) * 4;
            int dstRow = y * rw;
            for (int x = 0; x < rw; x++)
            {
                int si = srcRow + x * 4;
                double h180, s255, v255;
                RgbToHsvOpenCv(img.Bgra[si + 2], img.Bgra[si + 1], img.Bgra[si], out h180, out s255, out v255);
                bool hOk = hueWrap ? (h180 >= hMin || h180 <= hMax) : (h180 >= hMin && h180 <= hMax);
                if (hOk && s255 >= sMin && s255 <= sMax && v255 >= vMin && v255 <= vMax)
                {
                    mask[dstRow + x] = 1;
                    matchedPixels++;
                }
            }
        }

        var visited = new byte[totalPx];
        var blobs = new List<HsvBlob>();
        var queue = new int[Math.Min(totalPx, 65536)];
        var ptsX = new List<int>(256);
        var ptsY = new List<int>(256);
        int[] dx8 = new[] { -1, 0, 1, -1, 1, -1, 0, 1 };
        int[] dy8 = new[] { -1, -1, -1, 0, 0, 1, 1, 1 };

        for (int idx = 0; idx < totalPx; idx++)
        {
            if (mask[idx] == 0 || visited[idx] != 0) continue;
            ptsX.Clear();
            ptsY.Clear();
            int head = 0, tail = 0;
            if (queue.Length < totalPx) queue = new int[totalPx];
            queue[tail++] = idx;
            visited[idx] = 1;
            int minX = rw, minY = rh, maxX = 0, maxY = 0;
            long sumX = 0, sumY = 0;

            while (head < tail)
            {
                int cur = queue[head++];
                int cy = cur / rw;
                int cx = cur - cy * rw;
                ptsX.Add(cx);
                ptsY.Add(cy);
                sumX += cx;
                sumY += cy;
                if (cx < minX) minX = cx;
                if (cx > maxX) maxX = cx;
                if (cy < minY) minY = cy;
                if (cy > maxY) maxY = cy;
                for (int d = 0; d < 8; d++)
                {
                    int nx = cx + dx8[d];
                    int ny = cy + dy8[d];
                    if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) continue;
                    int ni = ny * rw + nx;
                    if (mask[ni] != 0 && visited[ni] == 0)
                    {
                        visited[ni] = 1;
                        queue[tail++] = ni;
                    }
                }
            }

            int area = ptsX.Count;
            if (area < minArea) continue;
            if (maxArea > 0 && area > maxArea) continue;

            double meanX = (double)sumX / area;
            double meanY = (double)sumY / area;
            double angleDeg = 0.0;
            double eigenRatio = 1.0;
            double asymmetry = 0.0;
            bool headingValid = false;

            if (computeHeading && area >= 5)
            {
                double cxx = 0, cxy = 0, cyy = 0;
                for (int i = 0; i < area; i++)
                {
                    double ux = ptsX[i] - meanX;
                    double uy = ptsY[i] - meanY;
                    cxx += ux * ux;
                    cxy += ux * uy;
                    cyy += uy * uy;
                }
                double trace = cxx + cyy;
                double diff = cxx - cyy;
                double disc = Math.Sqrt(Math.Max(0.0, diff * diff + 4.0 * cxy * cxy));
                double l1 = 0.5 * (trace + disc);
                double l2 = 0.5 * (trace - disc);
                eigenRatio = l2 > 1e-6 ? (l1 / l2) : (l1 > 1e-6 ? 999.0 : 1.0);
                // Principal eigenvector for l1
                double ax, ay;
                if (Math.Abs(cxy) > 1e-9)
                {
                    ax = l1 - cyy;
                    ay = cxy;
                }
                else if (cxx >= cyy)
                {
                    ax = 1.0; ay = 0.0;
                }
                else
                {
                    ax = 0.0; ay = 1.0;
                }
                double norm = Math.Sqrt(ax * ax + ay * ay);
                if (norm > 1e-9)
                {
                    ax /= norm;
                    ay /= norm;
                    double minProj = double.MaxValue, maxProj = double.MinValue;
                    double m3 = 0.0;
                    for (int i = 0; i < area; i++)
                    {
                        double proj = (ptsX[i] - meanX) * ax + (ptsY[i] - meanY) * ay;
                        if (proj < minProj) minProj = proj;
                        if (proj > maxProj) maxProj = proj;
                        m3 += proj * proj * proj;
                    }
                    asymmetry = Math.Abs(maxProj + minProj);
                    double std = Math.Sqrt(Math.Max(1e-9, l1 / Math.Max(1, area)));
                    double skew = (m3 / Math.Max(1, area)) / (std * std * std);
                    if (asymmetry >= 0.25)
                    {
                        if (maxProj < -minProj) { ax = -ax; ay = -ay; }
                    }
                    else if (Math.Abs(skew) > 0.02)
                    {
                        if (skew < 0) { ax = -ax; ay = -ay; }
                    }
                    else if (maxProj < -minProj)
                    {
                        ax = -ax;
                        ay = -ay;
                    }
                    // Clockwise from North (0 = up, 90 = right, 180 = down, 270 = left)
                    double deg = Math.Atan2(ax, -ay) * (180.0 / Math.PI);
                    deg = ((deg % 360.0) + 360.0) % 360.0;
                    angleDeg = deg;
                    double minEig = GetDouble(p, "minEigenRatio", 1.2);
                    double minAsym = GetDouble(p, "minAsymmetry", 0.06);
                    headingValid = (eigenRatio >= minEig && (asymmetry >= minAsym || Math.Abs(skew) >= 0.08));
                }
            }

            double ddx = meanX - nearX;
            double ddy = meanY - nearY;
            blobs.Add(new HsvBlob
            {
                Area = area,
                LocalCx = meanX,
                LocalCy = meanY,
                MinX = minX,
                MinY = minY,
                MaxX = maxX,
                MaxY = maxY,
                AngleDeg = angleDeg,
                EigenRatio = eigenRatio,
                Asymmetry = asymmetry,
                HeadingValid = headingValid,
                DistToNear = Math.Sqrt(ddx * ddx + ddy * ddy),
            });
        }

        if (sortBy == "near" || (sortBy.Length == 0 && hasNear))
            blobs.Sort((a, b) => a.DistToNear.CompareTo(b.DistToNear));
        else
            blobs.Sort((a, b) => b.Area.CompareTo(a.Area));

        var blobsOut = new List<object>();
        for (int i = 0; i < Math.Min(blobs.Count, maxBlobs); i++)
        {
            var b = blobs[i];
            blobsOut.Add(Ok(
                "area", b.Area,
                "x", Math.Round(region.X + b.LocalCx, 2),
                "y", Math.Round(region.Y + b.LocalCy, 2),
                "localX", Math.Round(b.LocalCx, 2),
                "localY", Math.Round(b.LocalCy, 2),
                "bbox", Ok("x", region.X + b.MinX, "y", region.Y + b.MinY, "width", b.MaxX - b.MinX + 1, "height", b.MaxY - b.MinY + 1),
                "angleDeg", Math.Round(b.AngleDeg, 2),
                "eigenRatio", Math.Round(b.EigenRatio, 3),
                "asymmetry", Math.Round(b.Asymmetry, 3),
                "headingValid", b.HeadingValid,
                "distToNear", Math.Round(b.DistToNear, 2)
            ));
        }

        var best = blobsOut.Count > 0 ? (Dictionary<string, object>)blobsOut[0] : null;
        return Ok(
            "found", best != null,
            "matchedPixels", matchedPixels,
            "ratio", totalPx > 0 ? Math.Round((double)matchedPixels / totalPx, 6) : 0.0,
            "count", blobsOut.Count,
            "x", best != null ? best["x"] : 0.0,
            "y", best != null ? best["y"] : 0.0,
            "area", best != null ? best["area"] : 0,
            "angleDeg", best != null ? best["angleDeg"] : 0.0,
            "headingValid", best != null ? best["headingValid"] : false,
            "best", best,
            "blobs", blobsOut
        );
    }

    private static readonly Dictionary<string, double[]> CardTemplateGridCache = new Dictionary<string, double[]>();

    private static double[] SampleRgbGrid(ImageData img, double cx, double cy, double halfW, double halfH)
    {
        var arr = new double[28 * 26 * 3];
        int idx = 0;
        for (int iy = 0; iy < 26; iy++)
        {
            double v = (iy + 0.5) / 26.0;
            int py = Math.Max(0, Math.Min(img.H - 1, (int)Math.Round(cy - halfH + v * 2.0 * halfH)));
            for (int ix = 0; ix < 28; ix++)
            {
                double u = (ix + 0.5) / 28.0;
                int px = Math.Max(0, Math.Min(img.W - 1, (int)Math.Round(cx - halfW + u * 2.0 * halfW)));
                int pi = (py * img.W + px) * 4;
                arr[idx++] = img.Bgra[pi + 2]; // R
                arr[idx++] = img.Bgra[pi + 1]; // G
                arr[idx++] = img.Bgra[pi];     // B
            }
        }
        return arr;
    }

    private static double[] SampleRgbGridExact(ImageData img, double x0, double y0, double w, double h)
    {
        var arr = new double[28 * 26 * 3];
        int idx = 0;
        for (int iy = 0; iy < 26; iy++)
        {
            double v = (iy + 0.5) / 26.0;
            int py = Math.Max(0, Math.Min(img.H - 1, (int)Math.Round(y0 + v * h)));
            for (int ix = 0; ix < 28; ix++)
            {
                double u = (ix + 0.5) / 28.0;
                int px = Math.Max(0, Math.Min(img.W - 1, (int)Math.Round(x0 + u * w)));
                int pi = (py * img.W + px) * 4;
                arr[idx++] = img.Bgra[pi + 2]; // R
                arr[idx++] = img.Bgra[pi + 1]; // G
                arr[idx++] = img.Bgra[pi];     // B
            }
        }
        return arr;
    }

    private static double[] GetCardTemplateGrid(Dictionary<string, object> t)
    {
        string key = GetString(t, "templateKey").Trim();
        if (key.Length > 0 && CardTemplateGridCache.ContainsKey(key)) return CardTemplateGridCache[key];
        Bitmap bmp = GetTemplateForParams(t);
        var img = ToBgra(bmp);
        var grid = SampleRgbGridExact(img, 0.0, 0.0, (double)img.W, (double)img.H);
        if (key.Length > 0) CardTemplateGridCache[key] = grid;
        return grid;
    }

    private static Dictionary<string, object> DetectCardStrip(Dictionary<string, object> p)
    {
        var img = GetCaptureBgra(GetInt(p, "captureId", 0));
        object rawTpls = null;
        if (p != null) p.TryGetValue("templates", out rawTpls);
        var tpls = new List<Tuple<string, int, double[]>>();
        if (rawTpls is System.Collections.IEnumerable)
        {
            foreach (var item in (System.Collections.IEnumerable)rawTpls)
            {
                var td = item as Dictionary<string, object>;
                if (td == null) continue;
                string name = GetString(td, "name").Trim();
                int ord = GetInt(td, "orderIndex", 0);
                double[] grid = GetCardTemplateGrid(td);
                if (name.Length > 0 && grid != null) tpls.Add(Tuple.Create(name, ord, grid));
            }
        }

        double baseW = Math.Max(320.0, GetDouble(p, "baseW", 1922.0));
        double baseH = Math.Max(200.0, GetDouble(p, "baseH", 1082.0));
        double sx = img.W / baseW;
        double sy = img.H / baseH;
        int xMin = Math.Max(0, (int)Math.Round(GetDouble(p, "xMinBase", 280.0) * sx));
        int xMax = Math.Min(img.W - 1, (int)Math.Round(GetDouble(p, "xMaxBase", 1585.0) * sx));

        // Auto-locate horizontal card strip footer/badge band (resolution & titlebar independent)
        int ySearchMin = Math.Max(0, (int)Math.Round(img.H * Math.Max(0.0, Math.Min(0.98, GetDouble(p, "ySearchMinRatio", 0.84)))));
        int ySearchMax = Math.Min(img.H - 1, (int)Math.Round(img.H * Math.Max(0.02, Math.Min(0.998, GetDouble(p, "ySearchMaxRatio", 0.992)))));
        int minRowHits = Math.Max(14, (int)Math.Round(24.0 * sx)); // step=2 -> >= ~48px dark bar (even 1 card!)
        int minBandH = Math.Max(8, (int)Math.Round(11.0 * sy));
        int maxBandH = Math.Max(20, (int)Math.Round(42.0 * sy));

        int bestTopY = -1;
        int bestBotY = -1;
        long bestMass = -1;
        int curTop = -1;
        long curMass = 0;

        for (int y = ySearchMin; y <= ySearchMax; y++)
        {
            int hits = 0;
            int rowOff = y * img.W;
            for (int x = xMin; x <= xMax; x += 2)
            {
                int pi = (rowOff + x) * 4;
                int b = img.Bgra[pi];
                int g = img.Bgra[pi + 1];
                int r = img.Bgra[pi + 2];
                int avg = (r + g + b) / 3;
                int mx = Math.Max(r, Math.Max(g, b));
                int mn = Math.Min(r, Math.Min(g, b));
                if (avg > 16 && avg < 102 && (mx - mn) <= 32) hits++;
            }
            bool isBarRow = hits >= minRowHits;
            if (isBarRow)
            {
                if (curTop < 0) { curTop = y; curMass = 0; }
                curMass += hits;
            }
            if ((!isBarRow || y == ySearchMax) && curTop >= 0)
            {
                int bandEnd = isBarRow ? y : (y - 1);
                int bh = bandEnd - curTop + 1;
                if (bh >= minBandH && bh <= maxBandH && curMass > bestMass)
                {
                    bestMass = curMass;
                    bestTopY = curTop;
                    bestBotY = bandEnd;
                }
                curTop = -1;
                curMass = 0;
            }
        }

        if (bestTopY < 0 || bestBotY <= bestTopY)
        {
            return Ok("ok", true, "count", 0, "cards", new List<object>(), "barTopBase", 0, "barBotBase", 0);
        }

        // Sample 3 digit-free horizontal lines inside the dark bar (top edge + bottom edge, avoiding center white numbers!)
        int pTop1 = Math.Min(bestBotY, bestTopY + Math.Max(1, (int)Math.Round(2.0 * sy)));
        int pTop2 = Math.Min(bestBotY, bestTopY + Math.Max(2, (int)Math.Round(4.0 * sy)));
        int pBot1 = Math.Max(bestTopY, bestBotY - Math.Max(1, (int)Math.Round(2.0 * sy)));
        int scanLen = xMax - xMin + 1;
        bool[] darkCol = new bool[scanLen];

        for (int i = 0; i < scanLen; i++)
        {
            int x = xMin + i;
            int[] ys = new[] { pTop1, pTop2, pBot1 };
            bool hit = false;
            for (int k = 0; k < ys.Length; k++)
            {
                int pi = (ys[k] * img.W + x) * 4;
                int b = img.Bgra[pi];
                int g = img.Bgra[pi + 1];
                int r = img.Bgra[pi + 2];
                int avg = (r + g + b) / 3;
                int mx = Math.Max(r, Math.Max(g, b));
                int mn = Math.Min(r, Math.Min(g, b));
                if (avg > 14 && avg < 108 && (mx - mn) <= 36) { hit = true; break; }
            }
            darkCol[i] = hit;
        }

        // Close tiny <=7px gaps caused by compression or tall digits touching bar edges
        int maxGap = Math.Max(4, (int)Math.Round(7.0 * sx));
        int idx = 0;
        while (idx < scanLen)
        {
            if (darkCol[idx]) { idx++; continue; }
            int gStart = idx;
            while (idx < scanLen && !darkCol[idx]) idx++;
            if (gStart > 0 && idx < scanLen && (idx - gStart) <= maxGap)
            {
                for (int f = gStart; f < idx; f++) darkCol[f] = true;
            }
        }

        var cardCentersBase = new List<Tuple<double, double>>();
        bool inBar = false;
        int bx0 = 0;
        for (int i = 0; i <= scanLen; i++)
        {
            bool cur = (i < scanLen) && darkCol[i];
            if (!inBar && cur)
            {
                inBar = true;
                bx0 = xMin + i;
            }
            else if (inBar && !cur)
            {
                inBar = false;
                int bx1 = xMin + i;
                double wBase = (bx1 - bx0) / sx;
                double cxBase = ((bx0 + bx1) / 2.0) / sx;
                if (wBase >= 84.0 && wBase <= 128.0 && cxBase >= 305.0 && cxBase <= 1530.0)
                {
                    // Verify bright card background above the dark bar to reject non-card dark UI bars
                    int byTop = Math.Max(0, bestTopY - (int)Math.Round(84.0 * sy));
                    int byBot = Math.Max(byTop + 1, bestTopY - (int)Math.Round(12.0 * sy));
                    int bxL = Math.Min(img.W - 1, bx0 + (int)Math.Round(10.0 * sx));
                    int bxR = Math.Max(bxL + 1, bx1 - (int)Math.Round(10.0 * sx));
                    int bright = 0, total = 0;
                    for (int yy = byTop; yy < byBot; yy += 4)
                    {
                        int ro = yy * img.W;
                        for (int xx = bxL; xx < bxR; xx += 4)
                        {
                            int pi = (ro + xx) * 4;
                            int avg = (img.Bgra[pi] + img.Bgra[pi + 1] + img.Bgra[pi + 2]) / 3;
                            if (avg >= 175) bright++;
                            total++;
                        }
                    }
                    if (total > 0 && ((double)bright / total) >= 0.25)
                    {
                        cardCentersBase.Add(Tuple.Create(cxBase, wBase));
                    }
                }
            }
        }

        double barTopBase = bestTopY / sy;
        double barBotBase = bestBotY / sy;
        double cardBodyCyBase = Math.Max(820.0, barTopBase - 46.0);
        double[] cyCands = new[] { barTopBase - 58.0, barTopBase - 54.0, barTopBase - 50.0 };
        double[] scCands = new[] { 0.74, 0.78, 0.82 };

        var cardsOut = new List<object>();
        foreach (var c in cardCentersBase)
        {
            double cxBase = c.Item1;
            double wBase = c.Item2;
            string bestName = "";
            int bestOrd = -1;
            double bestScore = -1.0;
            double secondScore = -1.0;

            foreach (double sc in scCands)
            {
                foreach (double cyBase in cyCands)
                {
                    var pCard = SampleRgbGridExact(img, ((cxBase + 1.0) - 45.0 * sc) * sx, (cyBase - 43.0 * sc) * sy, (90.0 * sc) * sx, (86.0 * sc) * sy);
                    foreach (var tp in tpls)
                    {
                        double sumDiff = 0.0;
                        double wSum = 0.0;
                        double[] tGrid = tp.Item3;
                        for (int iy = 0; iy < 26; iy++)
                        {
                            double v = (iy + 0.5) / 26.0;
                            for (int ix = 0; ix < 28; ix++)
                            {
                                double u = (ix + 0.5) / 28.0;
                                if (u > 0.60 && v < 0.44) continue;
                                double wt = 0.25;
                                if (u > 0.40 && v > 0.42) wt = 3.5;
                                else if (u > 0.16 && u < 0.62 && v < 0.26) wt = 2.5;
                                int bIdx = (iy * 28 + ix) * 3;
                                double dr = Math.Abs(pCard[bIdx] - tGrid[bIdx]);
                                double dg = Math.Abs(pCard[bIdx + 1] - tGrid[bIdx + 1]);
                                double db = Math.Abs(pCard[bIdx + 2] - tGrid[bIdx + 2]);
                                sumDiff += wt * (dr + dg + db) / 3.0;
                                wSum += wt * 255.0;
                            }
                        }
                        double sim = wSum > 0 ? 1.0 - (sumDiff / wSum) : 0.0;
                        if (sim > bestScore)
                        {
                            if (tp.Item1 != bestName && bestScore > secondScore) secondScore = bestScore;
                            bestScore = sim;
                            bestName = tp.Item1;
                            bestOrd = tp.Item2;
                        }
                        else if (tp.Item1 != bestName && sim > secondScore)
                        {
                            secondScore = sim;
                        }
                    }
                }
            }

            cardsOut.Add(Ok(
                "cx", (int)Math.Round(cxBase * sx),
                "cy", (int)Math.Round(cardBodyCyBase * sy),
                "cxBase", Math.Round(cxBase, 1),
                "cyBase", Math.Round(cardBodyCyBase, 1),
                "widthBase", Math.Round(wBase, 1),
                "name", bestName,
                "orderIndex", bestOrd,
                "score", Math.Round(bestScore, 4),
                "margin", Math.Round(bestScore - Math.Max(0.0, secondScore), 4)
            ));
        }

        return Ok(
            "ok", true,
            "count", cardsOut.Count,
            "cards", cardsOut,
            "barTopBase", Math.Round(barTopBase, 1),
            "barBotBase", Math.Round(barBotBase, 1)
        );
    }

    private static Dictionary<string, object> DetectSlotOccupancy(Dictionary<string, object> p)
    {
        var img = GetCaptureBgra(GetInt(p, "captureId", 0));
        double baseW = Math.Max(320.0, GetDouble(p, "baseW", 1922.0));
        double baseH = Math.Max(200.0, GetDouble(p, "baseH", 1082.0));
        int rows = Math.Max(1, Math.Min(20, GetInt(p, "rows", 2)));
        int cols = Math.Max(1, Math.Min(20, GetInt(p, "cols", 6)));
        double originX = GetDouble(p, "originX", 578.0);
        double originY = GetDouble(p, "originY", 480.0);
        double stepX = GetDouble(p, "stepX", 150.5);
        double stepY = GetDouble(p, "stepY", 155.0);
        double boxSize = Math.Max(8.0, GetDouble(p, "boxSize", 84.0));
        int darkSumMax = Math.Max(0, Math.Min(765, GetInt(p, "darkSumMax", 495)));
        double darkRatioMin = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "darkRatioMin", 0.04)));
        int satDiffMin = Math.Max(0, Math.Min(255, GetInt(p, "satDiffMin", 48)));
        double satRatioMin = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "satRatioMin", 0.06)));

        double sx = img.W / baseW;
        double sy = img.H / baseH;
        int totalSlots = rows * cols;
        int occupied = 0;
        var slotFlags = new List<bool>(totalSlots);
        double halfBox = boxSize * 0.5;
        for (int row = 0; row < rows; row++)
        {
            for (int col = 0; col < cols; col++)
            {
                double cx = originX + col * stepX;
                double cy = originY + row * stepY;
                int x0 = Math.Max(0, (int)Math.Round((cx - halfBox) * sx));
                int y0 = Math.Max(0, (int)Math.Round((cy - halfBox) * sy));
                int w = Math.Max(1, Math.Min(img.W - x0, (int)Math.Round(boxSize * sx)));
                int h = Math.Max(1, Math.Min(img.H - y0, (int)Math.Round(boxSize * sy)));
                long dark = 0;
                long sat = 0;
                long tot = (long)w * h;
                for (int dy = 0; dy < h; dy++)
                {
                    int pi = ((y0 + dy) * img.W + x0) * 4;
                    for (int dx = 0; dx < w; dx++)
                    {
                        int b = img.Bgra[pi];
                        int g = img.Bgra[pi + 1];
                        int r = img.Bgra[pi + 2];
                        if ((r + g + b) < darkSumMax) dark++;
                        int mx = Math.Max(r, Math.Max(g, b));
                        int mn = Math.Min(r, Math.Min(g, b));
                        if ((mx - mn) > satDiffMin) sat++;
                        pi += 4;
                    }
                }
                double darkRatio = tot > 0 ? (double)dark / tot : 0.0;
                double satRatio = tot > 0 ? (double)sat / tot : 0.0;
                bool isOcc = darkRatio >= darkRatioMin || satRatio >= satRatioMin;
                slotFlags.Add(isOcc);
                if (isOcc) occupied++;
            }
        }
        return Ok("ok", true, "total", totalSlots, "occupied", occupied, "empty", Math.Max(0, totalSlots - occupied), "slots", slotFlags);
    }

    private static Dictionary<string, object> Scan(Dictionary<string, object> p)
    {
        var totalSw = Stopwatch.StartNew();
        double captureMs = 0.0;
        int captureId = GetInt(p, "captureId", 0);
        IntPtr scanHwnd = GetHwnd(p);
        bool ephemeral = GetBool(p, "ephemeral", true);
        int ox = 0, oy = 0;
        int fullW = 0, fullH = 0;
        ImageData data;
        CaptureSource source;
        bool keepWgc = false;
        object rawChecks = null;
        if (p != null) p.TryGetValue("checks", out rawChecks);

        if (captureId > 0)
        {
            data = GetCaptureBgra(captureId);
            source = CaptureSource.ForStoredCapture(captureId);
            fullW = data.W;
            fullH = data.H;
        }
        else
        {
            IntPtr hwnd = GetHwnd(p);
            if (hwnd == IntPtr.Zero) throw new Exception("缺少 captureId 或 hwnd");
            string mode = GetString(p, "mode").Trim().ToLowerInvariant();
            if (mode.Length == 0) mode = "auto";
            source = new CaptureSource(mode);
            var capSw = Stopwatch.StartNew();

            bool hasOuterRegion = p.ContainsKey("region") && p["region"] != null && Convert.ToString(p["region"]).Trim().Length > 0;
            bool useDxgi = (mode == "dxgi");
            bool useWgc = (mode == "wgc" || mode == "wgc_hdr");
            bool useFastScreen = (mode == "fast_screen" || mode == "fast" || useDxgi);

            if (useWgc)
            {
                var info = WindowInfoOf(hwnd);
                if (info == null) throw new Exception("目标窗口已失效");
                int cw = Convert.ToInt32(info["client_width"]);
                int ch = Convert.ToInt32(info["client_height"]);
                fullW = cw;
                fullH = ch;
                Rectangle capRect = new Rectangle(0, 0, cw, ch);
                if (hasOuterRegion)
                {
                    capRect = RegionOf(p, cw, ch);
                    ox = 0; oy = 0;
                }
                else if (ephemeral && TryComputeChecksBoundingBox(rawChecks, cw, ch, out capRect))
                {
                    ox = capRect.X;
                    oy = capRect.Y;
                }
                data = CaptureWgcRegionData(hwnd, capRect.X, capRect.Y, capRect.Width, capRect.Height, source);
                if (data == null) throw new Exception("WGC 窗口区域捕获失败: " + _wgcLastError);
                source.HdrToSdr = mode == "wgc_hdr";
                if (source.HdrToSdr)
                {
                    byte[] lut = BuildHdrToSdrLut(GetDouble(p, "hdrExposure", 0.55));
                    int used = data.W * data.H * 4;
                    for (int k = 0; k < used; k += 4)
                    {
                        data.Bgra[k] = lut[data.Bgra[k]];
                        data.Bgra[k + 1] = lut[data.Bgra[k + 1]];
                        data.Bgra[k + 2] = lut[data.Bgra[k + 2]];
                    }
                }
                keepWgc = !ephemeral;
            }
            else if (useFastScreen)
            {
                var info = WindowInfoOf(hwnd);
                if (info == null) throw new Exception("目标窗口已失效");
                int cx = Convert.ToInt32(info["client_x"]);
                int cy = Convert.ToInt32(info["client_y"]);
                int cw = Convert.ToInt32(info["client_width"]);
                int ch = Convert.ToInt32(info["client_height"]);
                fullW = cw;
                fullH = ch;
                Rectangle capRect = new Rectangle(0, 0, cw, ch);
                if (hasOuterRegion)
                {
                    capRect = RegionOf(p, cw, ch);
                    ox = 0; oy = 0; // explicit outer region re-bases coordinates to 0,0 (matches legacy behavior)
                }
                else if (ephemeral && TryComputeChecksBoundingBox(rawChecks, cw, ch, out capRect))
                {
                    ox = capRect.X;
                    oy = capRect.Y;
                }
                source.Effective = "dxgi";
                data = CaptureDxgiRegionData(cx + capRect.X, cy + capRect.Y, capRect.Width, capRect.Height, !ephemeral);
                if (data == null && !useDxgi)
                {
                    source.Effective = "fast_screen";
                    source.Reason = "DXGI 未取得图像";
                    data = CaptureFastScreenRegionData(cx + capRect.X, cy + capRect.Y, capRect.Width, capRect.Height, !ephemeral);
                }
                if (data == null) throw new Exception("极速屏幕区域捕获失败");
                if (!ephemeral)
                {
                    var bmp = new Bitmap(data.W, data.H, PixelFormat.Format32bppArgb);
                    var bd = bmp.LockBits(new Rectangle(0, 0, data.W, data.H), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                    try
                    {
                        int rowBytes = data.W * 4;
                        long dstBase = bd.Scan0.ToInt64();
                        for (int y = 0; y < data.H; y++)
                            Marshal.Copy(data.Bgra, y * rowBytes, new IntPtr(dstBase + (long)y * bd.Stride), rowBytes);
                    }
                    finally { bmp.UnlockBits(bd); }
                    captureId = StoreCapture(bmp, source);
                    lock (CaptureLock) { AttachCaptureBgraLocked(captureId, data); }
                }
            }
            else
            {
                var bmp = CaptureClientBitmap(hwnd, mode, source);
                if (bmp == null) throw new Exception("截取窗口客户区失败");
                fullW = bmp.Width;
                fullH = bmp.Height;
                try
                {
                    Rectangle rect = new Rectangle(0, 0, fullW, fullH);
                    if (hasOuterRegion) rect = RegionOf(p, fullW, fullH);
                    else if (ephemeral && TryComputeChecksBoundingBox(rawChecks, fullW, fullH, out rect))
                    {
                        ox = rect.X;
                        oy = rect.Y;
                    }
                    if (ephemeral)
                    {
                        data = ToScanBgra(bmp, rect);
                        captureId = 0;
                    }
                    else
                    {
                        if (rect.Width != fullW || rect.Height != fullH)
                        {
                            var sub = bmp.Clone(rect, PixelFormat.Format32bppArgb);
                            bmp.Dispose();
                            bmp = sub;
                        }
                        captureId = StoreCapture(bmp, source);
                        bmp = null;
                        data = GetCaptureBgra(captureId);
                    }
                }
                finally { if (bmp != null) bmp.Dispose(); }
            }
            capSw.Stop();
            captureMs = Math.Round(capSw.Elapsed.TotalMilliseconds, 2);
        }

        var results = new Dictionary<string, object>();
        if (rawChecks is System.Collections.IEnumerable)
        {
            int idx = 0;
            foreach (var item in (System.Collections.IEnumerable)rawChecks)
            {
                var chk = item as Dictionary<string, object>;
                if (chk == null) throw new Exception("scan: invalid check " + idx);
                string cid = GetString(chk, "id");
                if (cid.Length == 0) cid = "chk_" + idx;
                string kind = GetString(chk, "kind").Trim().ToLowerInvariant();
                Dictionary<string, object> r = null;

                // Adjust check region/points if fast ROI capture offset is non-zero
                Dictionary<string, object> effChk = chk;
                if ((ox != 0 || oy != 0) && (kind == "color_ratio" || kind == "find_color" || kind == "template" || kind == "diff"))
                {
                    effChk = new Dictionary<string, object>(chk);
                    var adj = RegionOfOffset(chk, data.W, data.H, ox, oy);
                    effChk["region"] = string.Format("{0},{1},{2},{3}", adj.X, adj.Y, adj.Width, adj.Height);
                }
                else if ((ox != 0 || oy != 0) && kind == "pixels")
                {
                    effChk = new Dictionary<string, object>(chk);
                    string rawPts = GetString(chk, "points");
                    var lines = new List<string>();
                    foreach (var rawLine in rawPts.Split(new[] { '\r', '\n', ';' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        var parts = rawLine.Trim().Split(new[] { ',', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                        if (parts.Length < 3) continue;
                        int px, py;
                        if (!int.TryParse(parts[0], out px) || !int.TryParse(parts[1], out py)) continue;
                        string tol = parts.Length >= 4 ? parts[3] : "25";
                        lines.Add(string.Format("{0},{1},{2},{3}", px - ox, py - oy, parts[2], tol));
                    }
                    effChk["points"] = string.Join(";", lines.ToArray());
                }

                if (kind == "pixels")
                {
                    r = CheckPixelsData(data, effChk);
                }
                else if (kind == "color_ratio")
                {
                    r = ColorRatioData(data, effChk);
                    if (ox != 0 || oy != 0)
                    {
                        if (Convert.ToInt32(r["count"]) > 0)
                        {
                            r["centerX"] = Convert.ToInt32(r["centerX"]) + ox;
                            r["centerY"] = Convert.ToInt32(r["centerY"]) + oy;
                        }
                    }
                    r["matched"] = r.ContainsKey("found") ? r["found"] : false;
                }
                else if (kind == "find_color")
                {
                    r = FindColorData(data, effChk);
                    if ((ox != 0 || oy != 0) && Convert.ToBoolean(r["found"]))
                    {
                        r["x"] = Convert.ToInt32(r["x"]) + ox;
                        r["y"] = Convert.ToInt32(r["y"]) + oy;
                        r["centerX"] = Convert.ToInt32(r["centerX"]) + ox;
                        r["centerY"] = Convert.ToInt32(r["centerY"]) + oy;
                    }
                    r["matched"] = r.ContainsKey("found") ? r["found"] : false;
                }
                else if (kind == "template")
                {
                    r = MatchTemplateData(data, effChk);
                    if ((ox != 0 || oy != 0) && Convert.ToBoolean(r["found"]))
                    {
                        r["x"] = Convert.ToInt32(r["x"]) + ox;
                        r["y"] = Convert.ToInt32(r["y"]) + oy;
                        r["centerX"] = Convert.ToInt32(r["centerX"]) + ox;
                        r["centerY"] = Convert.ToInt32(r["centerY"]) + oy;
                        if (r.ContainsKey("all") && r["all"] is System.Collections.IEnumerable)
                        {
                            foreach (var mItem in (System.Collections.IEnumerable)r["all"])
                            {
                                var md = mItem as Dictionary<string, object>;
                                if (md == null) continue;
                                md["x"] = Convert.ToInt32(md["x"]) + ox;
                                md["y"] = Convert.ToInt32(md["y"]) + oy;
                                md["centerX"] = Convert.ToInt32(md["centerX"]) + ox;
                                md["centerY"] = Convert.ToInt32(md["centerY"]) + oy;
                            }
                        }
                    }
                    r["matched"] = r.ContainsKey("found") ? r["found"] : false;
                }
                else if (kind == "diff")
                {
                    int otherId = GetInt(effChk, "otherCaptureId", 0);
                    if (otherId > 0 && Captures.ContainsKey(otherId))
                    {
                        r = RegionDiffData(data, GetCaptureBgra(otherId), effChk);
                        double th = GetDouble(effChk, "threshold", 2.5);
                        double md = Convert.ToDouble(r["meanDiff"]);
                        r["matched"] = md >= th;
                    }
                    else
                    {
                        throw new Exception("diff: otherCaptureId is missing or expired");
                    }
                }
                else if (kind == "bar_fill")
                {
                    r = MeasureBarData(data, chk, ox, oy);
                }
                else if (kind == "radial_fill")
                {
                    r = MeasureRadialData(data, chk, ox, oy);
                }
                else if (kind == "hsv_ratio")
                {
                    r = HsvRatioData(data, chk, ox, oy);
                }
                else if (kind == "hsv_blobs")
                {
                    r = HsvBlobsData(data, chk, ox, oy);
                }
                else if (kind == "guide_path")
                {
                    r = GuidePathData(data, chk, ox, oy);
                }
                else if (kind == "flash_spike")
                {
                    r = FlashSpikeData(data, chk, ox, oy);
                }
                else if (kind == "roi_diff")
                {
                    r = RoiDiffData(data, chk, ox, oy, GetString(p, "roiScope"),
                        GetString(p, "roiTarget") + ":" + scanHwnd.ToInt64() + ":" + GetString(p, "region") +
                        ":" + source.Effective + ":" + source.HdrToSdr + ":" + source.Session, source.Seq);
                }
                else if (kind == "cursor_state")
                {
                    r = CursorStateCheck(chk, scanHwnd);
                }
                else if (kind == "audio_rms_spike")
                {
                    r = AudioRmsSpikeCheck(chk);
                }
                else if (kind == "audio_band_energy")
                {
                    r = AudioBandEnergyCheck(chk);
                }
                else if (kind == "audio_template_match")
                {
                    r = AudioTemplateMatchCheck(chk);
                }
                if (r == null) throw new Exception("scan: unknown kind " + kind + " (" + cid + ")");
                if (results.ContainsKey(cid)) throw new Exception("scan: duplicate id " + cid);
                results[cid] = r;
                idx++;
            }
        }
        // The WGC scratch buffer is reused on the next request, never attach it to the capture pool.
        if (keepWgc) captureId = StoreCapture(WgcBitmapFromScratch(data), source);
        totalSw.Stop();
        return source.Describe(Ok(
            "captureId", captureId,
            "width", fullW > 0 ? fullW : data.W,
            "height", fullH > 0 ? fullH : data.H,
            "roi_width", data.W,
            "roi_height", data.H,
            "capture_ms", captureMs,
            "results", results,
            "total_ms", Math.Round(totalSw.Elapsed.TotalMilliseconds, 2)
        ));
    }

    private static Dictionary<string, object> Bench(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        if (hwnd == IntPtr.Zero) throw new Exception("缺少 hwnd");
        int count = Math.Max(1, Math.Min(50, GetInt(p, "count", 10)));
        string reqMode = GetString(p, "mode").Trim().ToLowerInvariant();
        var modes = reqMode.Length > 0 ? new[] { reqMode } : new[] { "printwindow", "bitblt", "screen", "fast_screen", "dxgi" };
        var outModes = new Dictionary<string, object>();
        foreach (var mode in modes)
        {
            double sum = 0.0;
            double minMs = double.MaxValue;
            double maxMs = 0.0;
            int okCount = 0;
            int blankCount = 0;
            for (int i = 0; i < count; i++)
            {
                var sw = Stopwatch.StartNew();
                Bitmap bmp = CaptureClientBitmap(hwnd, mode);
                sw.Stop();
                double ms = sw.Elapsed.TotalMilliseconds;
                if (bmp != null)
                {
                    if (IsBlank(bmp)) blankCount++;
                    bmp.Dispose();
                    okCount++;
                    sum += ms;
                    if (ms < minMs) minMs = ms;
                    if (ms > maxMs) maxMs = ms;
                }
            }
            outModes[mode] = Ok(
                "ok", okCount > 0,
                "samples", okCount,
                "blank_count", blankCount,
                "avg_ms", okCount > 0 ? Math.Round(sum / okCount, 2) : 0.0,
                "min_ms", okCount > 0 ? Math.Round(minMs, 2) : 0.0,
                "max_ms", okCount > 0 ? Math.Round(maxMs, 2) : 0.0
            );
        }
        return Ok("count", count, "modes", outModes);
    }

}
