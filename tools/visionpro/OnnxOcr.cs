using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using OpenCvSharp;

namespace MeoVisionPro
{
    /// <summary>
    /// Generic Local ONNX OCR Engine (PP-OCRv3/v4 / RapidOCR compatible).
    /// Supports DBNet text detection + CRNN/SVTR CTC text recognition with in-memory session caching.
    /// Zero external Python/WinRT runtime dependency once standard ONNX models are placed in modelDir.
    /// </summary>
    internal static class OnnxOcrEngine
    {
        private static readonly object LockObj = new object();
        private static readonly Dictionary<string, (InferenceSession session, string provider, string fallbackReason)> Sessions =
            new Dictionary<string, (InferenceSession, string, string)>(StringComparer.OrdinalIgnoreCase);
        private static readonly Dictionary<string, string[]> DictCache = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);

        public static int LoadedSessionCount
        {
            get { lock (LockObj) { return Sessions.Count; } }
        }

        public static int ClearSessions()
        {
            lock (LockObj)
            {
                int count = Sessions.Count;
                foreach (var kv in Sessions)
                {
                    try { kv.Value.session?.Dispose(); } catch { }
                }
                Sessions.Clear();
                DictCache.Clear();
                return count;
            }
        }

        private sealed class ModelBundle
        {
            public string ModelDir;
            public string DetPath;
            public string RecPath;
            public string ClsPath;
            public string DictPath;
            public bool SingleLineReady => !string.IsNullOrEmpty(RecPath) && !string.IsNullOrEmpty(DictPath);
            public bool Ready => SingleLineReady && HasDet;
            public bool HasDet => !string.IsNullOrEmpty(DetPath);
        }

        private static string FindMatchingFile(string dir, string[] exactNames, string[] containsTokens, string ext)
        {
            if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return "";
            foreach (string name in exactNames)
            {
                string full = Path.Combine(dir, name);
                if (File.Exists(full)) return full;
            }
            try
            {
                foreach (string f in Directory.GetFiles(dir, "*" + ext))
                {
                    string fn = Path.GetFileName(f).ToLowerInvariant();
                    foreach (string tok in containsTokens)
                    {
                        if (fn.Contains(tok)) return f;
                    }
                }
            }
            catch { }
            return "";
        }

        private static ModelBundle ResolveBundle(string modelDir)
        {
            string dir = (modelDir ?? "").Trim();
            if (string.IsNullOrEmpty(dir))
            {
                string baseDir = AppContext.BaseDirectory;
                string[] candidates = new[]
                {
                    Path.Combine(baseDir, "..", "ocr-models"),
                    Path.Combine(baseDir, "ocr-models"),
                };
                foreach (string c in candidates)
                {
                    try
                    {
                        string full = Path.GetFullPath(c);
                        if (Directory.Exists(full)) { dir = full; break; }
                    }
                    catch { }
                }
            }

            var b = new ModelBundle { ModelDir = dir };
            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                b.DetPath = FindMatchingFile(dir, new[] { "det.onnx", "ch_PP-OCRv4_det_infer.onnx", "ch_PP-OCRv3_det_infer.onnx" }, new[] { "det" }, ".onnx");
                b.RecPath = FindMatchingFile(dir, new[] { "rec.onnx", "ch_PP-OCRv4_rec_infer.onnx", "ch_PP-OCRv3_rec_infer.onnx" }, new[] { "rec" }, ".onnx");
                b.ClsPath = FindMatchingFile(dir, new[] { "cls.onnx", "ch_ppocr_mobile_v2.0_cls_infer.onnx" }, new[] { "cls" }, ".onnx");
                b.DictPath = FindMatchingFile(dir, new[] { "keys.txt", "ppocr_keys_v1.txt", "dict.txt" }, new[] { "keys", "dict", "vocab" }, ".txt");
            }
            return b;
        }

        public static Dictionary<string, object> GetStatus(string modelDir)
        {
            var b = ResolveBundle(modelDir);
            var missing = new List<string>();
            if (string.IsNullOrEmpty(b.DetPath)) missing.Add("det.onnx");
            if (string.IsNullOrEmpty(b.RecPath)) missing.Add("rec.onnx");
            if (string.IsNullOrEmpty(b.DictPath)) missing.Add("keys.txt");
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "engine", "onnx" },
                { "ready", b.Ready },
                { "singleLineReady", b.SingleLineReady },
                { "hasDet", b.HasDet },
                { "modelDir", b.ModelDir ?? "" },
                { "detPath", b.DetPath ?? "" },
                { "recPath", b.RecPath ?? "" },
                { "clsPath", b.ClsPath ?? "" },
                { "dictPath", b.DictPath ?? "" },
                { "missing", missing },
                { "directmlCompiled", true },
                { "providerPreference", Program.GetOnnxEpPreference() },
                { "activeProviders", Program.GetActiveOnnxProvidersSnapshot() },
            };
        }

        private static (InferenceSession session, string provider, string fallbackReason) GetSessionEntry(string modelPath)
        {
            lock (LockObj)
            {
                if (Sessions.TryGetValue(modelPath, out var existing)) return existing;
                // Dynamic-width PP-OCR triggers per-width D3D12 shader recompilation under DirectML,
                // making CPU faster in 'auto' mode; honor explicit MEO_ONNX_EP=dml override if requested.
                bool preferGpu = Program.GetOnnxEpPreference() == "dml";
                var entry = Program.CreateOnnxSession(modelPath, preferGpu);
                Sessions[modelPath] = entry;
                return entry;
            }
        }

        private static InferenceSession GetSession(string modelPath)
        {
            return GetSessionEntry(modelPath).session;
        }

        private static string[] GetDict(string dictPath)
        {
            lock (LockObj)
            {
                if (DictCache.TryGetValue(dictPath, out var cached)) return cached;
                var list = new List<string> { "" }; // index 0 = CTC blank
                foreach (string line in File.ReadAllLines(dictPath, Encoding.UTF8))
                {
                    string ch = line.TrimEnd('\r', '\n');
                    if (ch.Length > 0) list.Add(ch);
                }
                list.Add(" ");
                var arr = list.ToArray();
                DictCache[dictPath] = arr;
                return arr;
            }
        }

        private static List<Rect> DetectTextBoxes(Mat bgr, string detPath, float thresh = 0.30f, float unclipRatio = 1.45f)
        {
            var boxes = new List<Rect>();
            int origW = bgr.Width;
            int origH = bgr.Height;
            if (origW < 4 || origH < 4) return boxes;

            const int maxSide = 960;
            double ratio = 1.0;
            int maxDim = Math.Max(origW, origH);
            if (maxDim > maxSide) ratio = (double)maxSide / maxDim;

            int resizeW = Math.Max(32, ((int)Math.Round(origW * ratio) / 32) * 32);
            int resizeH = Math.Max(32, ((int)Math.Round(origH * ratio) / 32) * 32);
            if (resizeW == 0) resizeW = 32;
            if (resizeH == 0) resizeH = 32;

            using var resized = new Mat();
            Cv2.Resize(bgr, resized, new Size(resizeW, resizeH), 0, 0, InterpolationFlags.Linear);

            int plane = resizeH * resizeW;
            float[] rawInput = new float[3 * plane];
            const float inv255 = 1f / 255f;
            const float invStdR = 1f / 0.229f;
            const float invStdG = 1f / 0.224f;
            const float invStdB = 1f / 0.225f;
            var indexer = resized.GetGenericIndexer<Vec3b>();
            int offG = plane;
            int offB = plane * 2;
            for (int y = 0; y < resizeH; y++)
            {
                int rowOff = y * resizeW;
                for (int x = 0; x < resizeW; x++)
                {
                    Vec3b px = indexer[y, x];
                    int idx = rowOff + x;
                    rawInput[idx] = (px.Item2 * inv255 - 0.485f) * invStdR;
                    rawInput[offG + idx] = (px.Item1 * inv255 - 0.456f) * invStdG;
                    rawInput[offB + idx] = (px.Item0 * inv255 - 0.406f) * invStdB;
                }
            }
            var input = new DenseTensor<float>(rawInput, new[] { 1, 3, resizeH, resizeW });

            var sess = GetSession(detPath);
            string inputName = sess.InputMetadata.Keys.First();
            using var results = sess.Run(new[] { NamedOnnxValue.CreateFromTensor(inputName, input) });
            var outTensor = results.First().AsTensor<float>();
            var dims = outTensor.Dimensions.ToArray();
            int outH = dims.Length >= 4 ? dims[2] : resizeH;
            int outW = dims.Length >= 4 ? dims[3] : resizeW;

            using var probMask = new Mat(outH, outW, MatType.CV_8UC1);
            var maskIdx = probMask.GetGenericIndexer<byte>();
            for (int y = 0; y < outH; y++)
            {
                for (int x = 0; x < outW; x++)
                {
                    float v = dims.Length >= 4 ? outTensor[0, 0, y, x] : outTensor[y * outW + x];
                    maskIdx[y, x] = v >= thresh ? (byte)255 : (byte)0;
                }
            }

            Cv2.FindContours(probMask, out Point[][] contours, out _, RetrievalModes.List, ContourApproximationModes.ApproxSimple);
            double scaleX = (double)origW / outW;
            double scaleY = (double)origH / outH;

            foreach (var c in contours)
            {
                if (c == null || c.Length < 4) continue;
                Rect r = Cv2.BoundingRect(c);
                if (r.Width < 3 || r.Height < 3) continue;
                double padX = Math.Max(2.0, r.Height * (unclipRatio - 1.0) * 0.6);
                double padY = Math.Max(2.0, r.Height * (unclipRatio - 1.0) * 0.45);
                int x0 = Math.Max(0, (int)Math.Floor((r.X - padX) * scaleX));
                int y0 = Math.Max(0, (int)Math.Floor((r.Y - padY) * scaleY));
                int x1 = Math.Min(origW, (int)Math.Ceiling((r.Right + padX) * scaleX));
                int y1 = Math.Min(origH, (int)Math.Ceiling((r.Bottom + padY) * scaleY));
                if (x1 - x0 >= 4 && y1 - y0 >= 4)
                {
                    boxes.Add(new Rect(x0, y0, x1 - x0, y1 - y0));
                }
            }

            boxes.Sort((a, b) =>
            {
                if (Math.Abs(a.Y - b.Y) <= Math.Max(8, Math.Min(a.Height, b.Height) / 2))
                    return a.X.CompareTo(b.X);
                return a.Y.CompareTo(b.Y);
            });
            return boxes;
        }

        private static (string text, double score)[] RecognizeBoxesBatched(Mat bgr, List<Rect> boxes, string recPath, string[] dict, int batchSize = 8)
        {
            const int targetH = 48;
            const float inv127_5 = 1f / 127.5f;
            int n = boxes.Count;
            var outputs = new (string text, double score)[n];
            if (n == 0) return outputs;

            // Sort box indices by resized width so each batch pads minimal wasted pixels
            var order = new (int origIdx, int targetW)[n];
            for (int i = 0; i < n; i++)
            {
                Rect b = boxes[i];
                int w = Math.Max(1, b.Width);
                int h = Math.Max(1, b.Height);
                int tw = Math.Max(16, Math.Min(640, (int)Math.Ceiling(w * ((double)targetH / h))));
                order[i] = (i, tw);
            }
            Array.Sort(order, (a, b) => a.targetW.CompareTo(b.targetW));

            var sess = GetSession(recPath);
            string inputName = sess.InputMetadata.Keys.First();

            for (int start = 0; start < n; start += batchSize)
            {
                int bs = Math.Min(batchSize, n - start);
                int maxW = order[start + bs - 1].targetW;
                int plane = targetH * maxW;
                int imgStride = 3 * plane;
                float[] batchBuf = new float[bs * imgStride];
                // Pad right side with 0.0f (neutral gray in [-1,1] space, matching PaddleOCR default zero-padding)

                for (int bi = 0; bi < bs; bi++)
                {
                    int origIdx = order[start + bi].origIdx;
                    int tw = order[start + bi].targetW;
                    using var crop = new Mat(bgr, boxes[origIdx]);
                    using var resized = new Mat();
                    Cv2.Resize(crop, resized, new Size(tw, targetH), 0, 0, InterpolationFlags.Linear);
                    var indexer = resized.GetGenericIndexer<Vec3b>();
                    int baseR = bi * imgStride;
                    int baseG = baseR + plane;
                    int baseB = baseG + plane;
                    for (int y = 0; y < targetH; y++)
                    {
                        int rowOff = y * maxW;
                        for (int x = 0; x < tw; x++)
                        {
                            Vec3b px = indexer[y, x];
                            int idx = rowOff + x;
                            batchBuf[baseR + idx] = px.Item2 * inv127_5 - 1f;
                            batchBuf[baseG + idx] = px.Item1 * inv127_5 - 1f;
                            batchBuf[baseB + idx] = px.Item0 * inv127_5 - 1f;
                        }
                    }
                }

                var input = new DenseTensor<float>(batchBuf, new[] { bs, 3, targetH, maxW });
                using var results = sess.Run(new[] { NamedOnnxValue.CreateFromTensor(inputName, input) });
                var outTensor = results.First().AsTensor<float>() as DenseTensor<float>;
                if (outTensor == null) continue;
                var dims = outTensor.Dimensions.ToArray();
                if (dims.Length < 3) continue;

                int steps = dims[1];
                int classes = dims[2];
                var span = outTensor.Buffer.Span;
                int batchStepStride = steps * classes;

                for (int bi = 0; bi < bs; bi++)
                {
                    int origIdx = order[start + bi].origIdx;
                    var sb = new StringBuilder();
                    int prevIdx = 0;
                    double scoreSum = 0;
                    int charCount = 0;
                    int bBase = bi * batchStepStride;

                    for (int t = 0; t < steps; t++)
                    {
                        int tBase = bBase + t * classes;
                        int bestIdx = 0;
                        float bestVal = span[tBase];
                        for (int c = 1; c < classes; c++)
                        {
                            float v = span[tBase + c];
                            if (v > bestVal)
                            {
                                bestVal = v;
                                bestIdx = c;
                            }
                        }
                        if (bestIdx > 0 && bestIdx != prevIdx && bestIdx < dict.Length)
                        {
                            sb.Append(dict[bestIdx]);
                            double conf = bestVal >= 0f && bestVal <= 1f ? bestVal : (1.0 / (1.0 + Math.Exp(-bestVal)));
                            scoreSum += conf;
                            charCount++;
                        }
                        prevIdx = bestIdx;
                    }
                    string txt = sb.ToString().Trim();
                    double avgScore = charCount > 0 ? Math.Round(scoreSum / charCount, 4) : 0.0;
                    outputs[origIdx] = (txt, avgScore);
                }
            }
            return outputs;
        }

        private static Mat ApplyOcrMatTransform(Mat src, double scale, int pad, string preprocess, bool invert, double contrast)
        {
            Mat work = src.Clone();
            try
            {
                string pp = (preprocess ?? "").Trim().ToLowerInvariant();
                bool doInvert = invert || pp == "invert" || pp == "invert_contrast";
                bool doBrightText = pp == "bright_text";
                double effContrast = contrast > 0.0 ? contrast : ((pp == "contrast" || pp == "invert_contrast") ? 1.65 : 1.0);
                if (doInvert || doBrightText || effContrast > 1.01)
                {
                    var idx = work.GetGenericIndexer<Vec3b>();
                    for (int y = 0; y < work.Height; y++)
                    {
                        for (int x = 0; x < work.Width; x++)
                        {
                            Vec3b px = idx[y, x];
                            double b = px.Item0, g = px.Item1, r = px.Item2;
                            if (doBrightText)
                            {
                                double lum = 0.299 * r + 0.587 * g + 0.114 * b;
                                byte v = lum >= 165 ? (byte)0 : (byte)255;
                                idx[y, x] = new Vec3b(v, v, v);
                                continue;
                            }
                            if (doInvert)
                            {
                                r = 255.0 - r; g = 255.0 - g; b = 255.0 - b;
                            }
                            if (effContrast > 1.01)
                            {
                                r = Math.Max(0, Math.Min(255, (r - 128.0) * effContrast + 128.0));
                                g = Math.Max(0, Math.Min(255, (g - 128.0) * effContrast + 128.0));
                                b = Math.Max(0, Math.Min(255, (b - 128.0) * effContrast + 128.0));
                            }
                            idx[y, x] = new Vec3b((byte)b, (byte)g, (byte)r);
                        }
                    }
                }
                if (scale > 1.01 && scale <= 6.0)
                {
                    var scaled = new Mat();
                    Cv2.Resize(work, scaled, new Size((int)Math.Round(work.Width * scale), (int)Math.Round(work.Height * scale)), 0, 0, InterpolationFlags.Cubic);
                    work.Dispose();
                    work = scaled;
                }
                if (pad > 0 && pad <= 128)
                {
                    Scalar border = (doInvert || doBrightText)
                        ? new Scalar(255, 255, 255)
                        : new Scalar(work.At<Vec3b>(0, 0).Item0, work.At<Vec3b>(0, 0).Item1, work.At<Vec3b>(0, 0).Item2);
                    var padded = new Mat();
                    Cv2.CopyMakeBorder(work, padded, pad, pad, pad, pad, BorderTypes.Constant, border);
                    work.Dispose();
                    work = padded;
                }
                return work;
            }
            catch
            {
                work.Dispose();
                throw;
            }
        }

        internal static Dictionary<string, object> RunOcrOnMat(
            Mat rawBgr,
            string modelDir,
            bool singleLine,
            float boxThresh,
            double scale,
            int pad,
            string preprocess,
            bool invert,
            double contrast,
            bool shmUsed)
        {
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var bundle = ResolveBundle(modelDir);
            if (!(singleLine ? bundle.SingleLineReady : bundle.Ready))
            {
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", bundle.SingleLineReady ? "OCR 缺少 det.onnx，仅可显式执行单行识别" : "ONNX OCR 模型未就绪（需要 rec.onnx 与 keys.txt）" },
                    { "modelDir", bundle.ModelDir ?? "" },
                };
            }
            if (rawBgr == null || rawBgr.Empty())
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "无法读取待识别图像" } };
            }

            Mat bgr = null;
            try
            {
                bool needTransform = scale > 1.01 || pad > 0 || !string.IsNullOrWhiteSpace(preprocess) || invert || contrast > 1.01;
                bgr = needTransform ? ApplyOcrMatTransform(rawBgr, scale, pad, preprocess, invert, contrast) : rawBgr;

                string[] dict = GetDict(bundle.DictPath);
                List<Rect> boxes = (!singleLine && bundle.HasDet)
                    ? DetectTextBoxes(bgr, bundle.DetPath, boxThresh)
                    : new List<Rect>();

                if (boxes.Count == 0)
                {
                    boxes.Add(new Rect(0, 0, bgr.Width, bgr.Height));
                }

                var recognized = RecognizeBoxesBatched(bgr, boxes, bundle.RecPath, dict, 8);
                var lines = new List<Dictionary<string, object>>();
                for (int i = 0; i < boxes.Count; i++)
                {
                    var box = boxes[i];
                    var (text, score) = recognized[i];
                    if (string.IsNullOrWhiteSpace(text)) continue;
                    lines.Add(new Dictionary<string, object>
                    {
                        { "text", text },
                        { "left", box.X },
                        { "top", box.Y },
                        { "width", box.Width },
                        { "height", box.Height },
                        { "x", box.X + box.Width / 2 },
                        { "y", box.Y + box.Height / 2 },
                        { "score", score },
                    });
                }

                string detProv = bundle.HasDet ? GetSessionEntry(bundle.DetPath).provider : "";
                string recProv = GetSessionEntry(bundle.RecPath).provider;
                string effProv = (detProv == "DirectML" || recProv == "DirectML") ? "DirectML" : "CPU";

                sw.Stop();
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "engine", "onnx" },
                    { "lang", "onnx" },
                    { "width", bgr.Width },
                    { "height", bgr.Height },
                    { "provider", effProv },
                    { "detProvider", detProv },
                    { "recProvider", recProv },
                    { "shmUsed", shmUsed },
                    { "elapsedMs", sw.ElapsedMilliseconds },
                    { "lines", lines },
                };
            }
            finally
            {
                if (bgr != null && !ReferenceEquals(bgr, rawBgr)) bgr.Dispose();
            }
        }

        public static Dictionary<string, object> RunOcr(JsonElement p)
        {
            string modelDir = p.TryGetProperty("modelDir", out var md) && md.ValueKind == JsonValueKind.String ? (md.GetString() ?? "") : "";
            string filePath = p.TryGetProperty("path", out var fp) && fp.ValueKind == JsonValueKind.String ? (fp.GetString() ?? "") : "";
            string shmName = p.TryGetProperty("shmName", out var sn) && sn.ValueKind == JsonValueKind.String ? (sn.GetString() ?? "") : "";
            string imgB64 = p.TryGetProperty("image", out var ib) && ib.ValueKind == JsonValueKind.String ? (ib.GetString() ?? "") : "";
            bool singleLine = p.TryGetProperty("singleLine", out var sl) && sl.ValueKind == JsonValueKind.True;
            float boxThresh = p.TryGetProperty("boxThresh", out var bt) && bt.ValueKind == JsonValueKind.Number ? (float)bt.GetDouble() : 0.30f;
            double scale = p.TryGetProperty("scale", out var sc) && sc.ValueKind == JsonValueKind.Number ? sc.GetDouble() : 1.0;
            int pad = p.TryGetProperty("pad", out var pd) && pd.ValueKind == JsonValueKind.Number ? pd.GetInt32() : 0;
            string preprocess = p.TryGetProperty("preprocess", out var pp) && pp.ValueKind == JsonValueKind.String ? (pp.GetString() ?? "") : "";
            bool invert = p.TryGetProperty("invert", out var inv) && inv.ValueKind == JsonValueKind.True;
            double contrast = p.TryGetProperty("contrast", out var ct) && ct.ValueKind == JsonValueKind.Number ? ct.GetDouble() : 0.0;

            Mat rawBgr = null;
            bool shmUsed = false;
            try
            {
                if (!string.IsNullOrWhiteSpace(shmName))
                {
                    rawBgr = Program.DecodeShmMat(shmName);
                    shmUsed = true;
                }
                else if (!string.IsNullOrWhiteSpace(filePath) && File.Exists(filePath))
                {
                    rawBgr = Cv2.ImRead(filePath, ImreadModes.Color);
                }
                else if (!string.IsNullOrWhiteSpace(imgB64))
                {
                    byte[] raw = Convert.FromBase64String(imgB64);
                    rawBgr = Cv2.ImDecode(raw, ImreadModes.Color);
                }
                return RunOcrOnMat(rawBgr, modelDir, singleLine, boxThresh, scale, pad, preprocess, invert, contrast, shmUsed);
            }
            finally
            {
                rawBgr?.Dispose();
            }
        }
    }
}
