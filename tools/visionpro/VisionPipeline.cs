using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Text.Json;
using OpenCvSharp;

namespace MeoVisionPro
{
    internal static partial class Program
    {
        /* ───────────────── GAP-141: Declarative Vision Preprocessing Pipeline & Batch Template Match ───────────────── */

        private sealed class PipelineState : IDisposable
        {
            public Mat Work;         // Current BGR or single-channel 8U image
            public Mat ColorMask;    // Accumulated binary pixel mask (CV_8UC1, 0/255)
            public Mat GeomMask;     // Accumulated geometric region mask (e.g. ring_mask, CV_8UC1, 0/255)
            public double ScaleX = 1.0;
            public double ScaleY = 1.0;
            public int PadLeft = 0;
            public int PadTop = 0;

            public void ReplaceWork(Mat next)
            {
                if (ReferenceEquals(Work, next)) return;
                Work?.Dispose();
                Work = next;
            }

            public void IntersectColorMask(Mat mask)
            {
                if (mask == null) return;
                if (ColorMask == null)
                {
                    ColorMask = mask;
                }
                else
                {
                    var combined = new Mat();
                    Cv2.BitwiseAnd(ColorMask, mask, combined);
                    ColorMask.Dispose();
                    mask.Dispose();
                    ColorMask = combined;
                }
            }

            public void IntersectGeomMask(Mat mask)
            {
                if (mask == null) return;
                if (GeomMask == null)
                {
                    GeomMask = mask;
                }
                else
                {
                    var combined = new Mat();
                    Cv2.BitwiseAnd(GeomMask, mask, combined);
                    GeomMask.Dispose();
                    mask.Dispose();
                    GeomMask = combined;
                }
            }

            public void Dispose()
            {
                GeomMask?.Dispose();
                ColorMask?.Dispose();
                Work?.Dispose();
            }
        }

        private static Mat EnsureGray(Mat src)
        {
            if (src.Channels() == 1) return src.Clone();
            var gray = new Mat();
            Cv2.CvtColor(src, gray, ColorConversionCodes.BGR2GRAY);
            return gray;
        }

        private static Mat EnsureBgr(Mat src)
        {
            if (src.Channels() == 3) return src.Clone();
            var bgr = new Mat();
            Cv2.CvtColor(src, bgr, ColorConversionCodes.GRAY2BGR);
            return bgr;
        }

        private static void ApplyRangeMaskOutput(PipelineState st, Mat mask, string output)
        {
            string mode = (output ?? "mask").Trim().ToLowerInvariant();
            if (mode == "binary")
            {
                st.ReplaceWork(mask.Clone());
                st.IntersectColorMask(mask);
            }
            else if (mode == "binary_inv" || mode == "text_on_white")
            {
                // White background (255), matched foreground drawn black (0) — ideal for OCR on bright/dim text
                var inv = new Mat();
                Cv2.BitwiseNot(mask, inv);
                st.ReplaceWork(inv);
                st.IntersectColorMask(mask);
            }
            else if (mode == "masked_bgr")
            {
                using var bgr = EnsureBgr(st.Work);
                var filtered = new Mat(bgr.Size(), MatType.CV_8UC3, Scalar.All(0));
                bgr.CopyTo(filtered, mask);
                st.ReplaceWork(filtered);
                st.IntersectColorMask(mask);
            }
            else
            {
                st.IntersectColorMask(mask);
            }
        }

        private static PipelineState RunOps(Mat srcRoiBgr, JsonElement opsEl)
        {
            var st = new PipelineState { Work = srcRoiBgr.Clone() };
            try
            {
                if (opsEl.ValueKind != JsonValueKind.Array) return st;
                int opIndex = 0;
                foreach (var opEl in opsEl.EnumerateArray())
                {
                    if (opEl.ValueKind != JsonValueKind.Object)
                        throw new Exception($"vision_pipeline: ops[{opIndex}] 必须是对象");
                    string op = GetStr(opEl, "op").Trim().ToLowerInvariant();
                    if (op.Length == 0) op = GetStr(opEl, "type").Trim().ToLowerInvariant();
                    if (op.Length == 0)
                        throw new Exception($"vision_pipeline: ops[{opIndex}] 缺少 op 字段");

                    switch (op)
                    {
                        case "rgb_range":
                        {
                            using var bgr = EnsureBgr(st.Work);
                            int rMin = Math.Max(0, Math.Min(255, GetInt(opEl, "rMin", 0)));
                            int rMax = Math.Max(0, Math.Min(255, GetInt(opEl, "rMax", 255)));
                            int gMin = Math.Max(0, Math.Min(255, GetInt(opEl, "gMin", 0)));
                            int gMax = Math.Max(0, Math.Min(255, GetInt(opEl, "gMax", 255)));
                            int bMin = Math.Max(0, Math.Min(255, GetInt(opEl, "bMin", 0)));
                            int bMax = Math.Max(0, Math.Min(255, GetInt(opEl, "bMax", 255)));
                            var mask = new Mat();
                            Cv2.InRange(bgr, new Scalar(bMin, gMin, rMin), new Scalar(bMax, gMax, rMax), mask);
                            if (GetBool(opEl, "invert", false))
                            {
                                using var raw = mask;
                                mask = new Mat();
                                Cv2.BitwiseNot(raw, mask);
                            }
                            ApplyRangeMaskOutput(st, mask, GetStr(opEl, "output", "mask"));
                            break;
                        }
                        case "hsv_range":
                        {
                            using var bgr = EnsureBgr(st.Work);
                            using var hsv = new Mat();
                            Cv2.CvtColor(bgr, hsv, ColorConversionCodes.BGR2HSV);
                            string space = GetStr(opEl, "hsvSpace", "deg").Trim().ToLowerInvariant();
                            bool isCv = space == "opencv" || space == "cv";
                            double hMin = GetDouble(opEl, "hMin", 0);
                            double hMax = GetDouble(opEl, "hMax", isCv ? 180 : 360);
                            double sMin = GetDouble(opEl, "sMin", 0);
                            double sMax = GetDouble(opEl, "sMax", isCv ? 255 : 100);
                            double vMin = GetDouble(opEl, "vMin", 0);
                            double vMax = GetDouble(opEl, "vMax", isCv ? 255 : 100);
                            if (!isCv)
                            {
                                hMin *= 0.5; hMax *= 0.5;
                                sMin *= 2.55; sMax *= 2.55;
                                vMin *= 2.55; vMax *= 2.55;
                            }
                            var mask = new Mat();
                            if (hMin <= hMax)
                            {
                                Cv2.InRange(hsv, new Scalar(hMin, sMin, vMin), new Scalar(hMax, sMax, vMax), mask);
                            }
                            else
                            {
                                using var m1 = new Mat();
                                using var m2 = new Mat();
                                Cv2.InRange(hsv, new Scalar(hMin, sMin, vMin), new Scalar(180, sMax, vMax), m1);
                                Cv2.InRange(hsv, new Scalar(0, sMin, vMin), new Scalar(hMax, sMax, vMax), m2);
                                Cv2.BitwiseOr(m1, m2, mask);
                            }
                            if (GetBool(opEl, "invert", false))
                            {
                                using var raw = mask;
                                mask = new Mat();
                                Cv2.BitwiseNot(raw, mask);
                            }
                            ApplyRangeMaskOutput(st, mask, GetStr(opEl, "output", "mask"));
                            break;
                        }
                        case "ring_mask":
                        {
                            int w = st.Work.Width, h = st.Work.Height;
                            double minDim = Math.Min(w, h);
                            int cx = HasProp(opEl, "cx") ? GetInt(opEl, "cx", w / 2) : w / 2;
                            int cy = HasProp(opEl, "cy") ? GetInt(opEl, "cy", h / 2) : h / 2;
                            int rInner = HasProp(opEl, "rInner")
                                ? Math.Max(0, GetInt(opEl, "rInner", 0))
                                : Math.Max(0, (int)Math.Floor(minDim * GetDouble(opEl, "innerRatio", 0.0)));
                            int rOuter = HasProp(opEl, "rOuter")
                                ? Math.Max(1, GetInt(opEl, "rOuter", (int)(minDim * 0.5)))
                                : Math.Max(1, (int)Math.Ceiling(minDim * GetDouble(opEl, "outerRatio", 0.5)));
                            var ring = new Mat(h, w, MatType.CV_8UC1, Scalar.All(0));
                            Cv2.Circle(ring, new Point(cx, cy), rOuter, Scalar.All(255), -1);
                            if (rInner > 0) Cv2.Circle(ring, new Point(cx, cy), rInner, Scalar.All(0), -1);
                            if (GetBool(opEl, "invert", false))
                            {
                                using var raw = ring;
                                ring = new Mat();
                                Cv2.BitwiseNot(raw, ring);
                            }
                            st.IntersectGeomMask(ring);
                            break;
                        }
                        case "grayscale":
                        {
                            st.ReplaceWork(EnsureGray(st.Work));
                            break;
                        }
                        case "invert":
                        {
                            var inv = new Mat();
                            Cv2.BitwiseNot(st.Work, inv);
                            st.ReplaceWork(inv);
                            break;
                        }
                        case "blur":
                        {
                            int k = Math.Max(1, Math.Min(31, GetInt(opEl, "ksize", 3)));
                            if ((k & 1) == 0) k += 1;
                            double sigma = Math.Max(0.0, GetDouble(opEl, "sigma", 0.0));
                            var blurred = new Mat();
                            Cv2.GaussianBlur(st.Work, blurred, new Size(k, k), sigma);
                            st.ReplaceWork(blurred);
                            break;
                        }
                        case "threshold":
                        {
                            using var gray = EnsureGray(st.Work);
                            double val = GetDouble(opEl, "value", 128);
                            double maxVal = GetDouble(opEl, "maxValue", 255);
                            string tMode = GetStr(opEl, "type", "binary").Trim().ToLowerInvariant();
                            ThresholdTypes tt = tMode switch
                            {
                                "binary_inv" => ThresholdTypes.BinaryInv,
                                "otsu" => ThresholdTypes.Binary | ThresholdTypes.Otsu,
                                "otsu_inv" => ThresholdTypes.BinaryInv | ThresholdTypes.Otsu,
                                "tozero" => ThresholdTypes.Tozero,
                                _ => ThresholdTypes.Binary,
                            };
                            var bin = new Mat();
                            Cv2.Threshold(gray, bin, val, maxVal, tt);
                            st.ReplaceWork(bin);
                            break;
                        }
                        case "adaptive_threshold":
                        {
                            using var gray = EnsureGray(st.Work);
                            int blockSize = Math.Max(3, Math.Min(99, GetInt(opEl, "blockSize", 11)));
                            if ((blockSize & 1) == 0) blockSize += 1;
                            double c = GetDouble(opEl, "c", 2.0);
                            var method = GetStr(opEl, "method", "gaussian").Trim().ToLowerInvariant() == "mean"
                                ? AdaptiveThresholdTypes.MeanC
                                : AdaptiveThresholdTypes.GaussianC;
                            var tType = GetBool(opEl, "invert", false) ? ThresholdTypes.BinaryInv : ThresholdTypes.Binary;
                            var bin = new Mat();
                            Cv2.AdaptiveThreshold(gray, bin, 255, method, tType, blockSize, c);
                            st.ReplaceWork(bin);
                            break;
                        }
                        case "canny":
                        {
                            using var gray = EnsureGray(st.Work);
                            double low = GetDouble(opEl, "low", 50);
                            double high = GetDouble(opEl, "high", 150);
                            var edges = new Mat();
                            Cv2.Canny(gray, edges, low, high);
                            st.ReplaceWork(edges);
                            break;
                        }
                        case "morphology":
                        {
                            string mode = GetStr(opEl, "mode", "open").Trim().ToLowerInvariant();
                            int k = Math.Max(1, Math.Min(31, GetInt(opEl, "ksize", 3)));
                            if ((k & 1) == 0) k += 1;
                            int iterations = Math.Max(1, Math.Min(10, GetInt(opEl, "iterations", 1)));
                            string shapeName = GetStr(opEl, "shape", "rect").Trim().ToLowerInvariant();
                            MorphShapes shape = shapeName switch
                            {
                                "ellipse" => MorphShapes.Ellipse,
                                "cross" => MorphShapes.Cross,
                                _ => MorphShapes.Rect,
                            };
                            MorphTypes mt = mode switch
                            {
                                "erode" => MorphTypes.Erode,
                                "dilate" => MorphTypes.Dilate,
                                "close" => MorphTypes.Close,
                                "gradient" => MorphTypes.Gradient,
                                _ => MorphTypes.Open,
                            };
                            using var kernel = Cv2.GetStructuringElement(shape, new Size(k, k));
                            bool targetMask = GetBool(opEl, "applyToMask", false) && st.ColorMask != null;
                            if (targetMask)
                            {
                                var nextM = new Mat();
                                Cv2.MorphologyEx(st.ColorMask, nextM, mt, kernel, iterations: iterations);
                                st.ColorMask.Dispose();
                                st.ColorMask = nextM;
                            }
                            else
                            {
                                var nextW = new Mat();
                                Cv2.MorphologyEx(st.Work, nextW, mt, kernel, iterations: iterations);
                                st.ReplaceWork(nextW);
                            }
                            break;
                        }
                        case "scale":
                        {
                            double factor = Math.Max(0.1, Math.Min(6.0, GetDouble(opEl, "factor", 2.0)));
                            int nw = Math.Max(1, (int)Math.Round(st.Work.Width * factor));
                            int nh = Math.Max(1, (int)Math.Round(st.Work.Height * factor));
                            string interpName = GetStr(opEl, "interp", factor >= 1.0 ? "cubic" : "area").Trim().ToLowerInvariant();
                            InterpolationFlags interp = interpName switch
                            {
                                "nearest" => InterpolationFlags.Nearest,
                                "linear" => InterpolationFlags.Linear,
                                "area" => InterpolationFlags.Area,
                                _ => InterpolationFlags.Cubic,
                            };
                            var scaled = new Mat();
                            Cv2.Resize(st.Work, scaled, new Size(nw, nh), 0, 0, interp);
                            st.ScaleX *= (double)nw / Math.Max(1, st.Work.Width);
                            st.ScaleY *= (double)nh / Math.Max(1, st.Work.Height);
                            st.ReplaceWork(scaled);
                            if (st.ColorMask != null)
                            {
                                var sm = new Mat();
                                Cv2.Resize(st.ColorMask, sm, new Size(nw, nh), 0, 0, InterpolationFlags.Nearest);
                                st.ColorMask.Dispose();
                                st.ColorMask = sm;
                            }
                            if (st.GeomMask != null)
                            {
                                var gm = new Mat();
                                Cv2.Resize(st.GeomMask, gm, new Size(nw, nh), 0, 0, InterpolationFlags.Nearest);
                                st.GeomMask.Dispose();
                                st.GeomMask = gm;
                            }
                            break;
                        }
                        case "pad":
                        {
                            int size = Math.Max(0, Math.Min(128, GetInt(opEl, "size", 8)));
                            if (size > 0)
                            {
                                Scalar color = st.Work.Channels() == 1 ? Scalar.All(255) : new Scalar(255, 255, 255);
                                if (HasProp(opEl, "color") && opEl.GetProperty("color").ValueKind == JsonValueKind.Array)
                                {
                                    var arr = opEl.GetProperty("color").EnumerateArray().Select(x => x.GetDouble()).ToArray();
                                    if (arr.Length >= 3) color = new Scalar(arr[2], arr[1], arr[0]); // RGB -> BGR
                                    else if (arr.Length == 1) color = Scalar.All(arr[0]);
                                }
                                var padded = new Mat();
                                Cv2.CopyMakeBorder(st.Work, padded, size, size, size, size, BorderTypes.Constant, color);
                                st.PadLeft += size;
                                st.PadTop += size;
                                st.ReplaceWork(padded);
                                if (st.ColorMask != null)
                                {
                                    var pm = new Mat();
                                    Cv2.CopyMakeBorder(st.ColorMask, pm, size, size, size, size, BorderTypes.Constant, Scalar.All(0));
                                    st.ColorMask.Dispose();
                                    st.ColorMask = pm;
                                }
                                if (st.GeomMask != null)
                                {
                                    var gm = new Mat();
                                    Cv2.CopyMakeBorder(st.GeomMask, gm, size, size, size, size, BorderTypes.Constant, Scalar.All(0));
                                    st.GeomMask.Dispose();
                                    st.GeomMask = gm;
                                }
                            }
                            break;
                        }
                        default:
                            throw new Exception($"vision_pipeline: 未知预处理算子 op=\"{op}\"");
                    }
                    opIndex++;
                }
                return st;
            }
            catch
            {
                st.Dispose();
                throw;
            }
        }

        private static Mat ResolveActiveBinaryMask(PipelineState st)
        {
            Mat baseMask;
            if (st.ColorMask != null)
            {
                baseMask = st.ColorMask.Clone();
            }
            else
            {
                using var gray = EnsureGray(st.Work);
                baseMask = new Mat();
                Cv2.Threshold(gray, baseMask, 127, 255, ThresholdTypes.Binary);
            }
            if (st.GeomMask != null)
            {
                var masked = new Mat();
                Cv2.BitwiseAnd(baseMask, st.GeomMask, masked);
                baseMask.Dispose();
                return masked;
            }
            return baseMask;
        }

        private static Mat ConvertFeatureMat(Mat src, string feature)
        {
            string feat = (feature ?? "").Trim().ToLowerInvariant();
            if (feat == "gradient")
            {
                using var g = EnsureGray(src);
                using var gx = new Mat();
                using var gy = new Mat();
                using var mag = new Mat();
                Cv2.Sobel(g, gx, MatType.CV_32F, 1, 0, 3);
                Cv2.Sobel(g, gy, MatType.CV_32F, 0, 1, 3);
                Cv2.Magnitude(gx, gy, mag);
                var grad = new Mat();
                mag.ConvertTo(grad, MatType.CV_8U, 0.5);
                return grad;
            }
            if (feat == "gray" || src.Channels() == 1) return EnsureGray(src);
            return EnsureBgr(src);
        }

        private static Dictionary<string, object> MatchTemplatesCore(
            Mat preparedSrc,
            Rect region,
            JsonElement templatesEl,
            JsonElement opsEl,
            bool applyOpsToTemplates,
            string feature,
            double defaultThreshold,
            string scaleText,
            int topK,
            double earlyStopScore,
            double scaleX,
            double scaleY,
            int padLeft,
            int padTop)
        {
            var sw = Stopwatch.StartNew();
            if (templatesEl.ValueKind != JsonValueKind.Array)
                throw new Exception("match_templates: templates 必须是非空数组");

            var scales = new SortedSet<double>(Comparer<double>.Create((a, b) => b.CompareTo(a)));
            foreach (var part in (scaleText ?? "1.0").Split(new[] { ',', ';', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (double.TryParse(part, out double s) && s > 0.05 && s <= 4.0) scales.Add(s);
            }
            if (scales.Count == 0) scales.Add(1.0);

            string effFeat = (feature ?? "").Trim().ToLowerInvariant();
            if (effFeat.Length == 0) effFeat = preparedSrc.Channels() == 1 ? "gray" : "color";

            using var srcFeat = ConvertFeatureMat(preparedSrc, effFeat);
            var missingKeys = new List<string>();
            var resolved = new List<(string id, string name, Mat tpl, bool ownsTpl, Mat mask, bool ownsMask, double threshold)>();
            try
            {
                int idx = 0;
                foreach (var item in templatesEl.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object)
                        throw new Exception($"match_templates: templates[{idx}] 必须是对象");
                    string id = GetStr(item, "id").Trim();
                    if (id.Length == 0) id = GetStr(item, "name").Trim();
                    if (id.Length == 0) id = "tpl_" + idx;
                    string name = GetStr(item, "name", id).Trim();
                    string tplKey = GetStr(item, "templateKey").Trim();
                    string tplB64 = GetStr(item, "image");
                    string maskKey = GetStr(item, "maskKey").Trim();
                    string maskB64 = GetStr(item, "mask");
                    double thr = HasProp(item, "threshold") ? GetDouble(item, "threshold", defaultThreshold) : defaultThreshold;

                    bool ownsTpl = false, ownsMask = false;
                    Mat tplMat = null, maskMat = null;
                    try
                    {
                        tplMat = ResolveCachedMat(tplKey, tplB64, ImreadModes.Color, "template_not_cached", out ownsTpl);
                    }
                    catch (Exception ex) when (ex.Message.Contains("template_not_cached"))
                    {
                        missingKeys.Add(tplKey.Length > 0 ? tplKey : id);
                        idx++;
                        continue;
                    }
                    if (tplMat == null) throw new Exception($"match_templates: templates[{idx}] 缺少图像数据");

                    if (maskKey.Length > 0 || maskB64.Length > 0)
                    {
                        try
                        {
                            maskMat = ResolveCachedMat(maskKey.Length > 0 ? ("mask:" + maskKey) : "", maskB64, ImreadModes.Grayscale, "mask_not_cached", out ownsMask);
                        }
                        catch (Exception ex) when (ex.Message.Contains("mask_not_cached"))
                        {
                            if (ownsTpl) tplMat.Dispose();
                            missingKeys.Add("mask:" + maskKey);
                            idx++;
                            continue;
                        }
                    }
                    resolved.Add((id, name, tplMat, ownsTpl, maskMat, ownsMask, thr));
                    idx++;
                }

                if (missingKeys.Count > 0)
                {
                    throw new Exception("template_not_cached:" + string.Join(",", missingKeys.Distinct()));
                }

                var hits = new List<Dictionary<string, object>>();
                int evaluated = 0;

                foreach (var item in resolved)
                {
                    evaluated++;
                    Mat workingTpl = item.tpl;
                    bool ownsWorking = false;
                    if (applyOpsToTemplates && opsEl.ValueKind == JsonValueKind.Array)
                    {
                        using var tplSt = RunOps(item.tpl, opsEl);
                        workingTpl = tplSt.Work.Clone();
                        ownsWorking = true;
                    }
                    try
                    {
                        double bestScore = -1.0;
                        Point bestLoc = default;
                        double bestScale = 1.0;
                        int bestW = workingTpl.Width, bestH = workingTpl.Height;

                        foreach (double sc in scales)
                        {
                            Mat scaled = null;
                            Mat scaledFeat = null;
                            Mat scaledMask = null;
                            try
                            {
                                if (Math.Abs(sc - 1.0) < 0.001)
                                {
                                    scaled = workingTpl;
                                }
                                else
                                {
                                    int nw = Math.Max(1, (int)Math.Round(workingTpl.Width * sc));
                                    int nh = Math.Max(1, (int)Math.Round(workingTpl.Height * sc));
                                    scaled = new Mat();
                                    Cv2.Resize(workingTpl, scaled, new Size(nw, nh), 0, 0, sc < 1.0 ? InterpolationFlags.Area : InterpolationFlags.Linear);
                                }
                                if (scaled.Width > srcFeat.Width || scaled.Height > srcFeat.Height) continue;

                                scaledFeat = ConvertFeatureMat(scaled, effFeat);
                                if (item.mask != null)
                                {
                                    var m = new Mat();
                                    if (item.mask.Width == scaled.Width && item.mask.Height == scaled.Height)
                                        item.mask.CopyTo(m);
                                    else
                                        Cv2.Resize(item.mask, m, new Size(scaled.Width, scaled.Height), 0, 0, InterpolationFlags.Nearest);
                                    Cv2.Threshold(m, m, 127, 255, ThresholdTypes.Binary);
                                    scaledMask = m;
                                }

                                using var resMap = new Mat();
                                if (scaledMask != null && Cv2.CountNonZero(scaledMask) >= 4)
                                {
                                    if (srcFeat.Channels() == 3)
                                    {
                                        using var m3 = new Mat();
                                        Cv2.CvtColor(scaledMask, m3, ColorConversionCodes.GRAY2BGR);
                                        Cv2.MatchTemplate(srcFeat, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed, m3);
                                    }
                                    else
                                    {
                                        Cv2.MatchTemplate(srcFeat, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed, scaledMask);
                                    }
                                }
                                else
                                {
                                    Cv2.MatchTemplate(srcFeat, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed);
                                }
                                Cv2.PatchNaNs(resMap, -1.0);
                                Cv2.MinMaxLoc(resMap, out _, out double maxVal, out _, out Point maxLoc);
                                if (!double.IsNaN(maxVal) && !double.IsInfinity(maxVal) && maxVal > bestScore)
                                {
                                    bestScore = maxVal;
                                    bestLoc = maxLoc;
                                    bestScale = sc;
                                    bestW = scaled.Width;
                                    bestH = scaled.Height;
                                }
                            }
                            finally
                            {
                                scaledMask?.Dispose();
                                scaledFeat?.Dispose();
                                if (scaled != null && !ReferenceEquals(scaled, workingTpl)) scaled.Dispose();
                            }
                        }

                        if (bestScore >= item.threshold)
                        {
                            double invSx = scaleX > 1e-6 ? (1.0 / scaleX) : 1.0;
                            double invSy = scaleY > 1e-6 ? (1.0 / scaleY) : 1.0;
                            double rx = region.X + Math.Max(0, (bestLoc.X - padLeft) * invSx);
                            double ry = region.Y + Math.Max(0, (bestLoc.Y - padTop) * invSy);
                            double rw = bestW * invSx;
                            double rh = bestH * invSy;
                            hits.Add(new Dictionary<string, object>
                            {
                                { "id", item.id },
                                { "name", item.name },
                                { "score", Math.Round(Math.Min(1.0, bestScore), 4) },
                                { "x", Math.Round(rx, 1) },
                                { "y", Math.Round(ry, 1) },
                                { "width", Math.Round(rw, 1) },
                                { "height", Math.Round(rh, 1) },
                                { "centerX", Math.Round(rx + rw * 0.5, 1) },
                                { "centerY", Math.Round(ry + rh * 0.5, 1) },
                                { "scale", bestScale },
                            });
                            if (earlyStopScore > 0 && bestScore >= earlyStopScore) break;
                        }
                    }
                    finally
                    {
                        if (ownsWorking) workingTpl.Dispose();
                    }
                }

                hits.Sort((a, b) => Convert.ToDouble(b["score"]).CompareTo(Convert.ToDouble(a["score"])));
                if (topK > 0 && hits.Count > topK) hits.RemoveRange(topK, hits.Count - topK);
                var best = hits.Count > 0 ? hits[0] : null;
                sw.Stop();
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "found", best != null },
                    { "matched", best != null },
                    { "count", hits.Count },
                    { "evaluated", evaluated },
                    { "best", best },
                    { "matches", hits },
                    { "id", best != null ? best["id"] : "" },
                    { "name", best != null ? best["name"] : "" },
                    { "score", best != null ? best["score"] : 0.0 },
                    { "x", best != null ? best["x"] : 0.0 },
                    { "y", best != null ? best["y"] : 0.0 },
                    { "width", best != null ? best["width"] : 0.0 },
                    { "height", best != null ? best["height"] : 0.0 },
                    { "centerX", best != null ? best["centerX"] : 0.0 },
                    { "centerY", best != null ? best["centerY"] : 0.0 },
                    { "elapsedMs", sw.ElapsedMilliseconds },
                    { "backend", "pro" },
                };
            }
            finally
            {
                foreach (var r in resolved)
                {
                    if (r.ownsTpl) r.tpl?.Dispose();
                    if (r.ownsMask) r.mask?.Dispose();
                }
            }
        }

        private static object MatchTemplates(JsonElement p)
        {
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            try
            {
                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);
                using var roi = new Mat(srcEntry.Bgr, region);
                JsonElement opsEl = HasProp(p, "ops") ? p.GetProperty("ops") : default;
                bool applyOpsToTemplates = GetBool(p, "applyOpsToTemplates", false);
                string feature = GetStr(p, "feature", "");
                if (feature.Length == 0 && GetBool(p, "grayscale", false)) feature = "gray";
                double threshold = GetDouble(p, "threshold", 0.72);
                string scales = GetStr(p, "scales", "1.0");
                int topK = Math.Max(1, Math.Min(64, GetInt(p, "topK", 5)));
                double earlyStop = GetDouble(p, "earlyStopScore", 0.0);
                JsonElement templatesEl = HasProp(p, "templates") ? p.GetProperty("templates") : default;

                using var st = RunOps(roi, opsEl);
                return MatchTemplatesCore(
                    st.Work, region, templatesEl, opsEl, applyOpsToTemplates,
                    feature, threshold, scales, topK, earlyStop,
                    st.ScaleX, st.ScaleY, st.PadLeft, st.PadTop);
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
            }
        }

        private static object VisionPipeline(JsonElement p)
        {
            var sw = Stopwatch.StartNew();
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            try
            {
                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);
                using var roi = new Mat(srcEntry.Bgr, region);
                JsonElement opsEl = HasProp(p, "ops") ? p.GetProperty("ops") : default;
                JsonElement headEl = HasProp(p, "head") ? p.GetProperty("head") : default;
                if (headEl.ValueKind != JsonValueKind.Object)
                    throw new Exception("vision_pipeline: 缺少 head 对象");
                string kind = GetStr(headEl, "kind").Trim().ToLowerInvariant();
                if (kind.Length == 0) kind = GetStr(headEl, "type").Trim().ToLowerInvariant();
                if (kind.Length == 0) throw new Exception("vision_pipeline: head 缺少 kind 字段");

                using var st = RunOps(roi, opsEl);
                double invSx = st.ScaleX > 1e-6 ? (1.0 / st.ScaleX) : 1.0;
                double invSy = st.ScaleY > 1e-6 ? (1.0 / st.ScaleY) : 1.0;

                switch (kind)
                {
                    case "mask_ratio":
                    {
                        using var mask = ResolveActiveBinaryMask(st);
                        int matchedPx = Cv2.CountNonZero(mask);
                        int denomPx = st.GeomMask != null ? Cv2.CountNonZero(st.GeomMask) : (mask.Width * mask.Height);
                        double ratio = denomPx > 0 ? (double)matchedPx / denomPx : 0.0;
                        double minRatio = GetDouble(headEl, "minRatio", 0.01);
                        double maxRatio = HasProp(headEl, "maxRatio") ? GetDouble(headEl, "maxRatio", 1.0) : 1.0;
                        int minPixels = GetInt(headEl, "minPixels", 0);
                        bool okMatch = ratio >= minRatio && ratio <= maxRatio && matchedPx >= minPixels;
                        double cx = region.X + region.Width * 0.5;
                        double cy = region.Y + region.Height * 0.5;
                        if (matchedPx > 0)
                        {
                            var m = Cv2.Moments(mask, true);
                            if (m.M00 > 1e-6)
                            {
                                cx = region.X + ((m.M10 / m.M00) - st.PadLeft) * invSx;
                                cy = region.Y + ((m.M01 / m.M00) - st.PadTop) * invSy;
                            }
                        }
                        sw.Stop();
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "kind", kind },
                            { "found", okMatch },
                            { "matched", okMatch },
                            { "ratio", Math.Round(ratio, 6) },
                            { "matchedPixels", matchedPx },
                            { "totalPixels", denomPx },
                            { "centerX", Math.Round(cx, 2) },
                            { "centerY", Math.Round(cy, 2) },
                            { "elapsedMs", sw.ElapsedMilliseconds },
                            { "backend", "pro" },
                        };
                    }
                    case "color_rects":
                    {
                        using var mask = ResolveActiveBinaryMask(st);
                        int minArea = Math.Max(1, GetInt(headEl, "minArea", 8));
                        int maxArea = Math.Max(0, GetInt(headEl, "maxArea", 0));
                        int minWidth = Math.Max(0, GetInt(headEl, "minWidth", 0));
                        int maxWidth = Math.Max(0, GetInt(headEl, "maxWidth", 0));
                        int minHeight = Math.Max(0, GetInt(headEl, "minHeight", 0));
                        int maxHeight = Math.Max(0, GetInt(headEl, "maxHeight", 0));
                        double minAspect = GetDouble(headEl, "minAspect", 0.0);
                        double maxAspect = GetDouble(headEl, "maxAspect", 0.0);
                        double minFill = GetDouble(headEl, "minFillRatio", 0.0);
                        int maxResults = Math.Max(1, Math.Min(100, GetInt(headEl, "maxResults", 20)));
                        string sortBy = GetStr(headEl, "sortBy", "area").Trim().ToLowerInvariant();

                        using var labels = new Mat();
                        using var stats = new Mat();
                        using var centroids = new Mat();
                        int n = Cv2.ConnectedComponentsWithStats(mask, labels, stats, centroids, PixelConnectivity.Connectivity8);
                        var rects = new List<Dictionary<string, object>>();
                        for (int i = 1; i < n; i++)
                        {
                            int area = stats.At<int>(i, (int)ConnectedComponentsTypes.Area);
                            int bx = stats.At<int>(i, (int)ConnectedComponentsTypes.Left);
                            int by = stats.At<int>(i, (int)ConnectedComponentsTypes.Top);
                            int bw = stats.At<int>(i, (int)ConnectedComponentsTypes.Width);
                            int bh = stats.At<int>(i, (int)ConnectedComponentsTypes.Height);
                            double mappedW = bw * invSx;
                            double mappedH = bh * invSy;
                            double mappedArea = area * invSx * invSy;
                            if (mappedArea < minArea) continue;
                            if (maxArea > 0 && mappedArea > maxArea) continue;
                            if (minWidth > 0 && mappedW < minWidth) continue;
                            if (maxWidth > 0 && mappedW > maxWidth) continue;
                            if (minHeight > 0 && mappedH < minHeight) continue;
                            if (maxHeight > 0 && mappedH > maxHeight) continue;
                            double aspect = mappedH > 1e-6 ? (mappedW / mappedH) : 0.0;
                            if (minAspect > 0 && aspect < minAspect) continue;
                            if (maxAspect > 0 && aspect > maxAspect) continue;
                            double fill = (bw * bh) > 0 ? ((double)area / (bw * bh)) : 0.0;
                            if (minFill > 0 && fill < minFill) continue;
                            double rx = region.X + (bx - st.PadLeft) * invSx;
                            double ry = region.Y + (by - st.PadTop) * invSy;
                            rects.Add(new Dictionary<string, object>
                            {
                                { "x", Math.Round(rx, 1) },
                                { "y", Math.Round(ry, 1) },
                                { "width", Math.Round(mappedW, 1) },
                                { "height", Math.Round(mappedH, 1) },
                                { "centerX", Math.Round(rx + mappedW * 0.5, 1) },
                                { "centerY", Math.Round(ry + mappedH * 0.5, 1) },
                                { "area", Math.Round(mappedArea, 1) },
                                { "aspect", Math.Round(aspect, 3) },
                                { "fillRatio", Math.Round(fill, 4) },
                            });
                        }
                        if (sortBy == "x") rects.Sort((a, b) => Convert.ToDouble(a["x"]).CompareTo(Convert.ToDouble(b["x"])));
                        else if (sortBy == "y") rects.Sort((a, b) => Convert.ToDouble(a["y"]).CompareTo(Convert.ToDouble(b["y"])));
                        else rects.Sort((a, b) => Convert.ToDouble(b["area"]).CompareTo(Convert.ToDouble(a["area"])));
                        if (rects.Count > maxResults) rects.RemoveRange(maxResults, rects.Count - maxResults);
                        var best = rects.Count > 0 ? rects[0] : null;
                        sw.Stop();
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "kind", kind },
                            { "found", best != null },
                            { "matched", best != null },
                            { "count", rects.Count },
                            { "best", best },
                            { "rects", rects },
                            { "x", best != null ? best["x"] : 0.0 },
                            { "y", best != null ? best["y"] : 0.0 },
                            { "centerX", best != null ? best["centerX"] : 0.0 },
                            { "centerY", best != null ? best["centerY"] : 0.0 },
                            { "elapsedMs", sw.ElapsedMilliseconds },
                            { "backend", "pro" },
                        };
                    }
                    case "profile_1d":
                    {
                        using var mask = ResolveActiveBinaryMask(st);
                        string axis = GetStr(headEl, "axis", "x").Trim().ToLowerInvariant();
                        bool alongX = axis != "y";
                        int len = alongX ? mask.Width : mask.Height;
                        int cross = alongX ? mask.Height : mask.Width;
                        var prof = new double[len];
                        var idx = mask.GetGenericIndexer<byte>();
                        int nonZero = 0;
                        if (alongX)
                        {
                            for (int x = 0; x < len; x++)
                            {
                                int cnt = 0;
                                for (int y = 0; y < cross; y++) if (idx[y, x] > 0) cnt++;
                                nonZero += cnt;
                                prof[x] = cross > 0 ? (double)cnt / cross : 0.0;
                            }
                        }
                        else
                        {
                            for (int y = 0; y < len; y++)
                            {
                                int cnt = 0;
                                for (int x = 0; x < cross; x++) if (idx[y, x] > 0) cnt++;
                                nonZero += cnt;
                                prof[y] = cross > 0 ? (double)cnt / cross : 0.0;
                            }
                        }

                        int smooth = Math.Max(1, Math.Min(15, GetInt(headEl, "smooth", 1)));
                        var smoothed = new double[len];
                        if (smooth <= 1)
                        {
                            Array.Copy(prof, smoothed, len);
                        }
                        else
                        {
                            int half = smooth / 2;
                            for (int i = 0; i < len; i++)
                            {
                                double s = 0; int c = 0;
                                for (int j = Math.Max(0, i - half); j <= Math.Min(len - 1, i + half); j++) { s += prof[j]; c++; }
                                smoothed[i] = c > 0 ? s / c : 0.0;
                            }
                        }

                        double minPeakVal = GetDouble(headEl, "minPeakValue", 0.25);
                        int minPeakDist = Math.Max(1, GetInt(headEl, "minPeakDistance", 3));
                        var peaks = new List<Dictionary<string, object>>();
                        int iPos = 0;
                        while (iPos < len)
                        {
                            if (smoothed[iPos] < minPeakVal) { iPos++; continue; }
                            int start = iPos;
                            double pkVal = smoothed[iPos];
                            int pkIdx = iPos;
                            while (iPos < len && smoothed[iPos] >= minPeakVal)
                            {
                                if (smoothed[iPos] > pkVal) { pkVal = smoothed[iPos]; pkIdx = iPos; }
                                iPos++;
                            }
                            int end = iPos - 1;
                            if (peaks.Count > 0 && (pkIdx - Convert.ToInt32(peaks[peaks.Count - 1]["index"])) < minPeakDist)
                            {
                                if (pkVal > Convert.ToDouble(peaks[peaks.Count - 1]["value"]))
                                {
                                    peaks[peaks.Count - 1] = new Dictionary<string, object>
                                    {
                                        { "index", pkIdx }, { "start", start }, { "end", end }, { "width", end - start + 1 }, { "value", Math.Round(pkVal, 4) },
                                    };
                                }
                            }
                            else
                            {
                                peaks.Add(new Dictionary<string, object>
                                {
                                    { "index", pkIdx }, { "start", start }, { "end", end }, { "width", end - start + 1 }, { "value", Math.Round(pkVal, 4) },
                                });
                            }
                        }

                        // 1D DFT periodicity analysis (mean-removed)
                        double mean = len > 0 ? smoothed.Average() : 0.0;
                        double maxVal = len > 0 ? smoothed.Max() : 0.0;
                        int domBin = 0;
                        double domMag = 0.0;
                        double totalPower = 0.0;
                        if (len >= 8)
                        {
                            using var sig = new Mat(1, len, MatType.CV_32FC1);
                            for (int i = 0; i < len; i++) sig.Set<float>(0, i, (float)(smoothed[i] - mean));
                            using var dft = new Mat();
                            Cv2.Dft(sig, dft, DftFlags.ComplexOutput);
                            int halfLen = len / 2;
                            for (int b = 1; b <= halfLen; b++)
                            {
                                Vec2f c = dft.At<Vec2f>(0, b);
                                double mag = Math.Sqrt(c.Item0 * c.Item0 + c.Item1 * c.Item1);
                                double pwr = mag * mag;
                                totalPower += pwr;
                                if (mag > domMag) { domMag = mag; domBin = b; }
                            }
                        }
                        double fftPowerRatio = totalPower > 1e-9 ? ((domMag * domMag) / totalPower) : 0.0;
                        double nonZeroRatio = (len * cross) > 0 ? ((double)nonZero / (len * cross)) : 0.0;

                        int minPeaks = GetInt(headEl, "minPeaks", 0);
                        int maxPeaks = HasProp(headEl, "maxPeaks") ? GetInt(headEl, "maxPeaks", int.MaxValue) : int.MaxValue;
                        double minFftRatio = GetDouble(headEl, "minFftPowerRatio", 0.0);
                        int minDomBin = GetInt(headEl, "minDominantBin", 0);
                        int maxDomBin = HasProp(headEl, "maxDominantBin") ? GetInt(headEl, "maxDominantBin", int.MaxValue) : int.MaxValue;
                        bool matched = peaks.Count >= minPeaks && peaks.Count <= maxPeaks
                            && fftPowerRatio >= minFftRatio
                            && domBin >= minDomBin && domBin <= maxDomBin;

                        sw.Stop();
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "kind", kind },
                            { "found", matched },
                            { "matched", matched },
                            { "axis", alongX ? "x" : "y" },
                            { "length", len },
                            { "nonZeroRatio", Math.Round(nonZeroRatio, 6) },
                            { "mean", Math.Round(mean, 5) },
                            { "max", Math.Round(maxVal, 5) },
                            { "peakCount", peaks.Count },
                            { "peaks", peaks },
                            { "fftDominantBin", domBin },
                            { "fftDominantMag", Math.Round(domMag, 4) },
                            { "fftPowerRatio", Math.Round(fftPowerRatio, 4) },
                            { "elapsedMs", sw.ElapsedMilliseconds },
                            { "backend", "pro" },
                        };
                    }
                    case "match_template":
                    case "match_best_template":
                    {
                        bool applyOpsToTemplates = GetBool(headEl, "applyOpsToTemplates", false);
                        string feature = GetStr(headEl, "feature", "");
                        if (feature.Length == 0 && GetBool(headEl, "grayscale", false)) feature = "gray";
                        double threshold = GetDouble(headEl, "threshold", 0.72);
                        string scales = GetStr(headEl, "scales", "1.0");
                        int topK = Math.Max(1, Math.Min(64, GetInt(headEl, "topK", kind == "match_template" ? 1 : 5)));
                        double earlyStop = GetDouble(headEl, "earlyStopScore", 0.0);
                        JsonElement templatesEl;
                        if (HasProp(headEl, "templates"))
                        {
                            templatesEl = headEl.GetProperty("templates");
                        }
                        else
                        {
                            // Wrap single template fields from head into a 1-element array
                            string singleJson = JsonSerializer.Serialize(new[]
                            {
                                new Dictionary<string, object>
                                {
                                    { "id", GetStr(headEl, "id", "template") },
                                    { "name", GetStr(headEl, "name", "template") },
                                    { "templateKey", GetStr(headEl, "templateKey") },
                                    { "image", GetStr(headEl, "image") },
                                    { "maskKey", GetStr(headEl, "maskKey") },
                                    { "mask", GetStr(headEl, "mask") },
                                    { "threshold", threshold },
                                },
                            }, JsonOpts);
                            using var singleDoc = JsonDocument.Parse(singleJson);
                            var resSingle = MatchTemplatesCore(
                                st.Work, region, singleDoc.RootElement, opsEl, applyOpsToTemplates,
                                feature, threshold, scales, topK, earlyStop,
                                st.ScaleX, st.ScaleY, st.PadLeft, st.PadTop);
                            resSingle["kind"] = kind;
                            return resSingle;
                        }
                        var resMulti = MatchTemplatesCore(
                            st.Work, region, templatesEl, opsEl, applyOpsToTemplates,
                            feature, threshold, scales, topK, earlyStop,
                            st.ScaleX, st.ScaleY, st.PadLeft, st.PadTop);
                        resMulti["kind"] = kind;
                        return resMulti;
                    }
                    case "ocr":
                    {
                        string modelDir = GetStr(headEl, "modelDir", "");
                        bool singleLine = GetBool(headEl, "singleLine", false);
                        float boxThresh = (float)GetDouble(headEl, "boxThresh", 0.30);
                        double ocrScale = GetDouble(headEl, "scale", 1.0);
                        int ocrPad = GetInt(headEl, "pad", 0);
                        using var ocrBgr = EnsureBgr(st.Work);
                        var ocrRes = OnnxOcrEngine.RunOcrOnMat(ocrBgr, modelDir, singleLine, boxThresh, ocrScale, ocrPad, "", false, 0.0, false);
                        if (ocrRes.TryGetValue("lines", out var rawLinesObj) && rawLinesObj is List<Dictionary<string, object>> rawLines)
                        {
                            double effScale = ocrScale > 1.01 ? ocrScale : 1.0;
                            foreach (var ln in rawLines)
                            {
                                double l = (Convert.ToDouble(ln["left"]) - ocrPad) / effScale;
                                double t = (Convert.ToDouble(ln["top"]) - ocrPad) / effScale;
                                double w = Convert.ToDouble(ln["width"]) / effScale;
                                double h = Convert.ToDouble(ln["height"]) / effScale;
                                double gx = region.X + Math.Max(0, (l - st.PadLeft) * invSx);
                                double gy = region.Y + Math.Max(0, (t - st.PadTop) * invSy);
                                double gw = w * invSx;
                                double gh = h * invSy;
                                ln["left"] = Math.Round(gx, 1);
                                ln["top"] = Math.Round(gy, 1);
                                ln["width"] = Math.Round(gw, 1);
                                ln["height"] = Math.Round(gh, 1);
                                ln["x"] = Math.Round(gx + gw * 0.5, 1);
                                ln["y"] = Math.Round(gy + gh * 0.5, 1);
                            }
                            string text = string.Join("\n", rawLines.Select(ln => Convert.ToString(ln["text"]) ?? ""));
                            ocrRes["text"] = text;
                            ocrRes["found"] = rawLines.Count > 0;
                            ocrRes["matched"] = rawLines.Count > 0;
                        }
                        else
                        {
                            ocrRes["text"] = "";
                            ocrRes["found"] = false;
                            ocrRes["matched"] = false;
                        }
                        ocrRes["kind"] = kind;
                        sw.Stop();
                        ocrRes["elapsedMs"] = sw.ElapsedMilliseconds;
                        return ocrRes;
                    }
                    default:
                        throw new Exception($"vision_pipeline: 未知输出头 head.kind=\"{kind}\"");
                }
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
            }
        }
    }
}
