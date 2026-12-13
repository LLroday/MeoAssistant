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
        private static readonly Dictionary<string, InferenceSession> Sessions = new Dictionary<string, InferenceSession>(StringComparer.OrdinalIgnoreCase);
        private static readonly Dictionary<string, string[]> DictCache = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);

        private sealed class ModelBundle
        {
            public string ModelDir;
            public string DetPath;
            public string RecPath;
            public string ClsPath;
            public string DictPath;
            public bool Ready => !string.IsNullOrEmpty(RecPath) && !string.IsNullOrEmpty(DictPath);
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
                { "hasDet", b.HasDet },
                { "modelDir", b.ModelDir ?? "" },
                { "detPath", b.DetPath ?? "" },
                { "recPath", b.RecPath ?? "" },
                { "clsPath", b.ClsPath ?? "" },
                { "dictPath", b.DictPath ?? "" },
                { "missing", missing },
            };
        }

        private static InferenceSession GetSession(string modelPath)
        {
            lock (LockObj)
            {
                if (Sessions.TryGetValue(modelPath, out var existing)) return existing;
                var opts = new SessionOptions
                {
                    GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                    IntraOpNumThreads = Math.Max(1, Math.Min(4, Environment.ProcessorCount / 2)),
                };
                var sess = new InferenceSession(modelPath, opts);
                Sessions[modelPath] = sess;
                return sess;
            }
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

            var input = new DenseTensor<float>(new[] { 1, 3, resizeH, resizeW });
            float[] mean = { 0.485f, 0.456f, 0.406f };
            float[] std = { 0.229f, 0.224f, 0.225f };
            int plane = resizeH * resizeW;
            var indexer = resized.GetGenericIndexer<Vec3b>();
            for (int y = 0; y < resizeH; y++)
            {
                for (int x = 0; x < resizeW; x++)
                {
                    Vec3b px = indexer[y, x];
                    input[0, 0, y, x] = (px.Item2 / 255f - mean[0]) / std[0];
                    input[0, 1, y, x] = (px.Item1 / 255f - mean[1]) / std[1];
                    input[0, 2, y, x] = (px.Item0 / 255f - mean[2]) / std[2];
                }
            }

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

        private static (string text, double score) RecognizeCrop(Mat crop, string recPath, string[] dict)
        {
            const int targetH = 48;
            int w = Math.Max(1, crop.Width);
            int h = Math.Max(1, crop.Height);
            int targetW = Math.Max(16, Math.Min(640, (int)Math.Ceiling(w * ((double)targetH / h))));

            using var resized = new Mat();
            Cv2.Resize(crop, resized, new Size(targetW, targetH), 0, 0, InterpolationFlags.Linear);

            var input = new DenseTensor<float>(new[] { 1, 3, targetH, targetW });
            var indexer = resized.GetGenericIndexer<Vec3b>();
            for (int y = 0; y < targetH; y++)
            {
                for (int x = 0; x < targetW; x++)
                {
                    Vec3b px = indexer[y, x];
                    input[0, 0, y, x] = (px.Item2 / 255f - 0.5f) / 0.5f;
                    input[0, 1, y, x] = (px.Item1 / 255f - 0.5f) / 0.5f;
                    input[0, 2, y, x] = (px.Item0 / 255f - 0.5f) / 0.5f;
                }
            }

            var sess = GetSession(recPath);
            string inputName = sess.InputMetadata.Keys.First();
            using var results = sess.Run(new[] { NamedOnnxValue.CreateFromTensor(inputName, input) });
            var outTensor = results.First().AsTensor<float>();
            var dims = outTensor.Dimensions.ToArray();
            if (dims.Length < 3) return ("", 0.0);

            int steps = dims[1];
            int classes = dims[2];
            var sb = new StringBuilder();
            int prevIdx = 0;
            double scoreSum = 0;
            int charCount = 0;

            for (int t = 0; t < steps; t++)
            {
                int bestIdx = 0;
                float bestVal = outTensor[0, t, 0];
                for (int c = 1; c < classes; c++)
                {
                    float v = outTensor[0, t, c];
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
            return (txt, avgScore);
        }

        public static Dictionary<string, object> RunOcr(JsonElement p)
        {
            string modelDir = p.TryGetProperty("modelDir", out var md) && md.ValueKind == JsonValueKind.String ? (md.GetString() ?? "") : "";
            string filePath = p.TryGetProperty("path", out var fp) && fp.ValueKind == JsonValueKind.String ? (fp.GetString() ?? "") : "";
            string imgB64 = p.TryGetProperty("image", out var ib) && ib.ValueKind == JsonValueKind.String ? (ib.GetString() ?? "") : "";
            bool singleLine = p.TryGetProperty("singleLine", out var sl) && sl.ValueKind == JsonValueKind.True;
            float boxThresh = p.TryGetProperty("boxThresh", out var bt) && bt.ValueKind == JsonValueKind.Number ? (float)bt.GetDouble() : 0.30f;

            var bundle = ResolveBundle(modelDir);
            if (!bundle.Ready)
            {
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "error", "ONNX OCR 模型未就绪（需要 rec.onnx 与 keys.txt）" },
                    { "modelDir", bundle.ModelDir ?? "" },
                };
            }

            Mat bgr = null;
            try
            {
                if (!string.IsNullOrWhiteSpace(filePath) && File.Exists(filePath))
                {
                    bgr = Cv2.ImRead(filePath, ImreadModes.Color);
                }
                else if (!string.IsNullOrWhiteSpace(imgB64))
                {
                    byte[] raw = Convert.FromBase64String(imgB64);
                    bgr = Cv2.ImDecode(raw, ImreadModes.Color);
                }
                if (bgr == null || bgr.Empty())
                {
                    return new Dictionary<string, object> { { "ok", false }, { "error", "无法读取待识别图像" } };
                }

                string[] dict = GetDict(bundle.DictPath);
                List<Rect> boxes = (!singleLine && bundle.HasDet)
                    ? DetectTextBoxes(bgr, bundle.DetPath, boxThresh)
                    : new List<Rect>();

                if (boxes.Count == 0)
                {
                    boxes.Add(new Rect(0, 0, bgr.Width, bgr.Height));
                }

                var lines = new List<Dictionary<string, object>>();
                foreach (var box in boxes)
                {
                    using var crop = new Mat(bgr, box);
                    var (text, score) = RecognizeCrop(crop, bundle.RecPath, dict);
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

                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "engine", "onnx" },
                    { "lang", "onnx" },
                    { "width", bgr.Width },
                    { "height", bgr.Height },
                    { "lines", lines },
                };
            }
            finally
            {
                bgr?.Dispose();
            }
        }
    }
}
