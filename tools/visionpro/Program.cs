using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Linq;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using OpenCvSharp;

namespace MeoVisionPro
{
    internal static class Program
    {
        private sealed class CachedImage : IDisposable
        {
            public Mat Bgr;
            public Mat Gray;
            public Mat Gradient;

            public Mat GetFeature(string feature)
            {
                if (feature == "color") return Bgr;
                if (Gray == null)
                {
                    Gray = new Mat();
                    Cv2.CvtColor(Bgr, Gray, ColorConversionCodes.BGR2GRAY);
                }
                if (feature == "gradient")
                {
                    if (Gradient == null)
                    {
                        using var gx = new Mat();
                        using var gy = new Mat();
                        using var mag = new Mat();
                        Cv2.Sobel(Gray, gx, MatType.CV_32F, 1, 0, 3);
                        Cv2.Sobel(Gray, gy, MatType.CV_32F, 0, 1, 3);
                        Cv2.Magnitude(gx, gy, mag);
                        Gradient = new Mat();
                        mag.ConvertTo(Gradient, MatType.CV_8U, 0.5);
                    }
                    return Gradient;
                }
                return Gray;
            }

            public long EstimatedBytes
            {
                get
                {
                    long total = 0;
                    if (Bgr != null && !Bgr.IsDisposed) total += Bgr.Total() * Bgr.ElemSize();
                    if (Gray != null && !Gray.IsDisposed) total += Gray.Total() * Gray.ElemSize();
                    if (Gradient != null && !Gradient.IsDisposed) total += Gradient.Total() * Gradient.ElemSize();
                    return total;
                }
            }

            public void Dispose()
            {
                Gradient?.Dispose();
                Gray?.Dispose();
                Bgr?.Dispose();
            }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize);

        private const int MaxSourceCount = 8;
        private const long MaxSourceBudgetBytes = 192L * 1024L * 1024L;
        private const int MaxTemplateCount = 64;
        private const long MaxTemplateBudgetBytes = 64L * 1024L * 1024L;

        private static readonly Dictionary<string, CachedImage> SourceCache = new Dictionary<string, CachedImage>();
        private static readonly Queue<string> SourceOrder = new Queue<string>();
        private static readonly Dictionary<string, Mat> TemplateCache = new Dictionary<string, Mat>();
        private static readonly Dictionary<string, long> TemplateBytes = new Dictionary<string, long>();
        private static readonly Queue<string> TemplateOrder = new Queue<string>();
        private static long _totalTemplateBytes = 0;
        private static readonly Dictionary<string, InferenceSession> OnnxCache = new Dictionary<string, InferenceSession>();
        private static readonly Queue<string> OnnxOrder = new Queue<string>();
        private static readonly Dictionary<string, Mat> PrevFlowGray = new Dictionary<string, Mat>();
        private static readonly Queue<string> PrevFlowOrder = new Queue<string>();
        private static readonly Dictionary<string, Mat> PrevHeightGray = new Dictionary<string, Mat>();
        private static readonly Queue<string> PrevHeightOrder = new Queue<string>();
        private static readonly Dictionary<string, Mat> PrevVertGray = new Dictionary<string, Mat>();
        private static readonly Queue<string> PrevVertOrder = new Queue<string>();
        private static readonly object ShmReadLock = new object();
        private static byte[] _shmReuseBuf = null;

        private static readonly JsonSerializerOptions JsonOpts = new JsonSerializerOptions
        {
            PropertyNamingPolicy = null,
            WriteIndented = false,
        };

        public static int Main()
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                int id = 0;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    var root = doc.RootElement;
                    if (root.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.Number)
                        id = idEl.GetInt32();
                    string method = root.TryGetProperty("method", out var mEl) ? (mEl.GetString() ?? "") : "";
                    JsonElement p = root.TryGetProperty("params", out var pEl) && pEl.ValueKind == JsonValueKind.Object
                        ? pEl
                        : default;
                    object result = Dispatch(method, p);
                    WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } });
                }
                catch (Exception ex)
                {
                    WriteJson(new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", ex.Message } });
                }
            }
            return 0;
        }

        private static void WriteJson(object obj)
        {
            Console.WriteLine(JsonSerializer.Serialize(obj, JsonOpts));
            Console.Out.Flush();
        }

        private static object Dispatch(string method, JsonElement p)
        {
            switch (method)
            {
                case "ping":
                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "engine", "meo-vision-pro" },
                        { "version", "1.1.0" },
                        { "opencv", Cv2.GetVersionString() },
                        { "onnxruntime", true },
                        { "onnx_directml_compiled", true },
                        { "onnx_provider_preference", GetOnnxEpPreference() },
                        { "active_onnx_providers", GetActiveOnnxProvidersSnapshot() },
                        { "capabilities", new[] { "register_image", "match_template", "hsv_blob_analyze", "feature_match", "detect_onnx", "ocr_onnx", "ocr_onnx_status", "build_pyramid", "forward_probe", "estimate_ground_height", "vertical_motion_probe", "shm_frame", "shm_ocr", "directml_gpu", "trim_memory", "memory_stats" } },
                    };
                case "register_image": return RegisterImage(p);
                case "match_template": return MatchTemplate(p);
                case "hsv_blob_analyze": return HsvBlobAnalyze(p);
                case "feature_match": return FeatureMatch(p);
                case "detect_onnx": return DetectOnnx(p);
                case "ocr_onnx": return OnnxOcrEngine.RunOcr(p);
                case "ocr_onnx_status":
                    return OnnxOcrEngine.GetStatus(p.TryGetProperty("modelDir", out var omd) && omd.ValueKind == JsonValueKind.String ? (omd.GetString() ?? "") : "");
                case "build_pyramid": return BuildPyramid(p);
                case "forward_probe": return ForwardProbe(p);
                case "forward_probe_reset": return ForwardProbeReset(p);
                case "estimate_ground_height": return EstimateGroundHeight(p);
                case "vertical_motion_probe": return VerticalMotionProbe(p);
                case "trim_memory": return TrimMemory(p);
                case "memory_stats": return MemoryStats();
                case "shutdown":
                    Environment.Exit(0);
                    return null;
                default:
                    throw new Exception("Unknown vision-pro method: " + method);
            }
        }

        /* ───────────────────── JSON Helpers ───────────────────── */

        private static int ClearMatMap(Dictionary<string, Mat> map, Queue<string> order)
        {
            int count = map.Count;
            foreach (var kv in map)
            {
                try { kv.Value?.Dispose(); } catch { }
            }
            map.Clear();
            order.Clear();
            return count;
        }

        private static object MemoryStats()
        {
            long managedBytes = GC.GetTotalMemory(false);
            long privateBytes = 0;
            long workingSetBytes = 0;
            try
            {
                using var proc = Process.GetCurrentProcess();
                proc.Refresh();
                privateBytes = proc.PrivateMemorySize64;
                workingSetBytes = proc.WorkingSet64;
            }
            catch { }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "managedBytes", managedBytes },
                { "privateBytes", privateBytes },
                { "workingSetBytes", workingSetBytes },
                { "sourceCount", SourceCache.Count },
                { "sourceBytes", EstimateSourceCacheBytes() },
                { "templateCount", TemplateCache.Count },
                { "templateBytes", _totalTemplateBytes },
                { "onnxDetSessions", OnnxCache.Count },
                { "onnxOcrSessions", OnnxOcrEngine.LoadedSessionCount },
                { "probeFrameCount", PrevFlowGray.Count + PrevHeightGray.Count + PrevVertGray.Count },
                { "shmBufBytes", _shmReuseBuf?.Length ?? 0 },
            };
        }

        private static object TrimMemory(JsonElement p)
        {
            bool clearCaches = GetBool(p, "clearCaches", false);
            bool unloadModels = GetBool(p, "unloadModels", false);
            bool compactLoh = GetBool(p, "compactLoh", true);
            bool trimWorkingSet = GetBool(p, "trimWorkingSet", true);

            long beforeManaged = GC.GetTotalMemory(false);
            long beforePrivate = 0;
            long beforeWs = 0;
            try
            {
                using var proc = Process.GetCurrentProcess();
                proc.Refresh();
                beforePrivate = proc.PrivateMemorySize64;
                beforeWs = proc.WorkingSet64;
            }
            catch { }

            int clearedProbes = 0;
            clearedProbes += ClearMatMap(PrevFlowGray, PrevFlowOrder);
            clearedProbes += ClearMatMap(PrevHeightGray, PrevHeightOrder);
            clearedProbes += ClearMatMap(PrevVertGray, PrevVertOrder);

            lock (ShmReadLock) { _shmReuseBuf = null; }

            int clearedSources = 0;
            int clearedTemplates = 0;
            if (clearCaches)
            {
                clearedSources = SourceCache.Count;
                foreach (var kv in SourceCache) { try { kv.Value.Dispose(); } catch { } }
                SourceCache.Clear();
                SourceOrder.Clear();

                clearedTemplates = ClearMatMap(TemplateCache, TemplateOrder);
                TemplateBytes.Clear();
                _totalTemplateBytes = 0;
            }

            int clearedModels = 0;
            if (unloadModels)
            {
                clearedModels += OnnxCache.Count;
                foreach (var kv in OnnxCache) { try { kv.Value?.Dispose(); } catch { } }
                OnnxCache.Clear();
                OnnxOrder.Clear();
                clearedModels += OnnxOcrEngine.ClearSessions();
                lock (OnnxProviderLock) { ActiveOnnxProviders.Clear(); }
            }

            if (compactLoh)
            {
                try { GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce; } catch { }
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, true, true);
                GC.WaitForPendingFinalizers();
                try { GCSettings.LargeObjectHeapCompactionMode = GCLargeObjectHeapCompactionMode.CompactOnce; } catch { }
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, true, true);
            }

            if (trimWorkingSet)
            {
                try
                {
                    using var proc = Process.GetCurrentProcess();
                    SetProcessWorkingSetSize(proc.Handle, new IntPtr(-1), new IntPtr(-1));
                }
                catch { }
            }

            long afterManaged = GC.GetTotalMemory(false);
            long afterPrivate = 0;
            long afterWs = 0;
            try
            {
                using var proc = Process.GetCurrentProcess();
                proc.Refresh();
                afterPrivate = proc.PrivateMemorySize64;
                afterWs = proc.WorkingSet64;
            }
            catch { }

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "clearedProbes", clearedProbes },
                { "clearedSources", clearedSources },
                { "clearedTemplates", clearedTemplates },
                { "clearedModels", clearedModels },
                { "beforeManagedBytes", beforeManaged },
                { "afterManagedBytes", afterManaged },
                { "beforePrivateBytes", beforePrivate },
                { "afterPrivateBytes", afterPrivate },
                { "beforeWorkingSetBytes", beforeWs },
                { "afterWorkingSetBytes", afterWs },
            };
        }

        private static string GetStr(JsonElement p, string key, string def = "")
        {
            if (p.ValueKind != JsonValueKind.Object) return def;
            if (!p.TryGetProperty(key, out var el)) return def;
            if (el.ValueKind == JsonValueKind.String) return el.GetString() ?? def;
            if (el.ValueKind == JsonValueKind.Number || el.ValueKind == JsonValueKind.True || el.ValueKind == JsonValueKind.False)
                return el.ToString();
            return def;
        }

        private static double GetDouble(JsonElement p, string key, double def = 0.0)
        {
            if (p.ValueKind != JsonValueKind.Object || !p.TryGetProperty(key, out var el)) return def;
            if (el.ValueKind == JsonValueKind.Number && el.TryGetDouble(out double d)) return d;
            if (el.ValueKind == JsonValueKind.String && double.TryParse(el.GetString(), out double ds)) return ds;
            return def;
        }

        private static int GetInt(JsonElement p, string key, int def = 0)
        {
            return (int)Math.Round(GetDouble(p, key, def));
        }

        private static bool GetBool(JsonElement p, string key, bool def = false)
        {
            if (p.ValueKind != JsonValueKind.Object || !p.TryGetProperty(key, out var el)) return def;
            if (el.ValueKind == JsonValueKind.True) return true;
            if (el.ValueKind == JsonValueKind.False) return false;
            if (el.ValueKind == JsonValueKind.String && bool.TryParse(el.GetString(), out bool b)) return b;
            return def;
        }

        private static bool HasProp(JsonElement p, string key)
        {
            return p.ValueKind == JsonValueKind.Object && p.TryGetProperty(key, out var el)
                && el.ValueKind != JsonValueKind.Null && el.ValueKind != JsonValueKind.Undefined;
        }

        private static Rect ParseRegion(string raw, int maxW, int maxH)
        {
            if (string.IsNullOrWhiteSpace(raw)) return new Rect(0, 0, maxW, maxH);
            var parts = raw.Split(new[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length != 4) return new Rect(0, 0, maxW, maxH);
            if (!double.TryParse(parts[0], out double rx) || !double.TryParse(parts[1], out double ry)
                || !double.TryParse(parts[2], out double rw) || !double.TryParse(parts[3], out double rh))
                return new Rect(0, 0, maxW, maxH);
            int x = Math.Max(0, Math.Min(maxW - 1, (int)Math.Round(rx)));
            int y = Math.Max(0, Math.Min(maxH - 1, (int)Math.Round(ry)));
            int w = Math.Max(1, Math.Min(maxW - x, (int)Math.Round(rw)));
            int h = Math.Max(1, Math.Min(maxH - y, (int)Math.Round(rh)));
            return new Rect(x, y, w, h);
        }

        internal static Mat DecodeShmMat(string shmName)
        {
            if (string.IsNullOrWhiteSpace(shmName)) throw new Exception("shmName 为空");
            using var mmf = MemoryMappedFile.OpenExisting(shmName, MemoryMappedFileRights.Read);
            using var header = mmf.CreateViewAccessor(0, 8, MemoryMappedFileAccess.Read);
            int w = header.ReadInt32(0);
            int h = header.ReadInt32(4);
            if (w <= 0 || h <= 0 || w > 16384 || h > 16384)
                throw new Exception($"共享内存帧尺寸无效: {w}x{h}");
            int byteLen = w * h * 4;
            lock (ShmReadLock)
            {
                if (_shmReuseBuf == null || _shmReuseBuf.Length < byteLen)
                    _shmReuseBuf = new byte[byteLen];
                using (var body = mmf.CreateViewAccessor(8, byteLen, MemoryMappedFileAccess.Read))
                {
                    body.ReadArray(0, _shmReuseBuf, 0, byteLen);
                }
                using var matBgra = new Mat(h, w, MatType.CV_8UC4);
                Marshal.Copy(_shmReuseBuf, 0, matBgra.Data, byteLen);
                var bgr = new Mat();
                Cv2.CvtColor(matBgra, bgr, ColorConversionCodes.BGRA2BGR);
                return bgr;
            }
        }

        private static Mat DecodeMat(string b64, ImreadModes mode = ImreadModes.Color)
        {
            if (string.IsNullOrEmpty(b64)) throw new Exception("图像 base64 为空");
            int comma = b64.IndexOf(',');
            if (comma >= 0 && comma < 64 && b64.StartsWith("data:", StringComparison.OrdinalIgnoreCase))
                b64 = b64.Substring(comma + 1);
            byte[] bytes = Convert.FromBase64String(b64);
            var mat = Cv2.ImDecode(bytes, mode);
            if (mat == null || mat.Empty()) throw new Exception("无法解码图像");
            return mat;
        }

        private static Mat LoadFileMat(string filePath, ImreadModes mode = ImreadModes.Color)
        {
            if (!File.Exists(filePath)) throw new Exception("图像文件不存在: " + filePath);
            byte[] bytes = File.ReadAllBytes(filePath);
            var mat = Cv2.ImDecode(bytes, mode);
            if (mat == null || mat.Empty()) throw new Exception("无法解码图像文件: " + filePath);
            return mat;
        }

        private static long EstimateSourceCacheBytes()
        {
            long sum = 0;
            foreach (var kv in SourceCache) sum += kv.Value.EstimatedBytes;
            return sum;
        }

        private static CachedImage CacheSource(string key, Mat bgr)
        {
            if (SourceCache.TryGetValue(key, out var existing))
            {
                existing.Dispose();
                SourceCache.Remove(key);
            }
            else
            {
                SourceOrder.Enqueue(key);
            }
            var entry = new CachedImage { Bgr = bgr };
            SourceCache[key] = entry;
            while (SourceOrder.Count > 0 && !SourceCache.ContainsKey(SourceOrder.Peek()))
                SourceOrder.Dequeue();
            while (SourceCache.Count > MaxSourceCount || (SourceCache.Count > 1 && EstimateSourceCacheBytes() > MaxSourceBudgetBytes))
            {
                if (SourceOrder.Count == 0) break;
                string old = SourceOrder.Dequeue();
                if (old == key) continue;
                if (SourceCache.TryGetValue(old, out var oldImg))
                {
                    oldImg.Dispose();
                    SourceCache.Remove(old);
                }
            }
            return entry;
        }

        private static object RegisterImage(JsonElement p)
        {
            string key = GetStr(p, "key").Trim();
            if (key.Length == 0) key = GetStr(p, "sourceKey").Trim();
            if (key.Length == 0) throw new Exception("register_image 缺少 key");
            string filePath = GetStr(p, "path").Trim();
            string b64 = GetStr(p, "image");
            if (filePath.Length == 0 && b64.Length == 0)
            {
                if (SourceCache.TryGetValue(key, out var existing))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "key", key }, { "width", existing.Bgr.Width }, { "height", existing.Bgr.Height },
                        { "cached", true }, { "backend", "pro" },
                    };
                }
                throw new Exception("register_image 需要 path 或 image");
            }
            Mat bgr = filePath.Length > 0 ? LoadFileMat(filePath) : DecodeMat(b64);
            var cached = CacheSource(key, bgr);
            return new Dictionary<string, object>
            {
                { "ok", true }, { "key", key }, { "width", cached.Bgr.Width }, { "height", cached.Bgr.Height },
                { "cached", false }, { "backend", "pro" },
            };
        }

        private static CachedImage ResolveSource(JsonElement p, out bool owns)
        {
            owns = false;
            string sourceShm = GetStr(p, "sourceShm").Trim();
            if (sourceShm.Length > 0)
            {
                owns = true;
                return new CachedImage { Bgr = DecodeShmMat(sourceShm) };
            }
            string sourceKey = GetStr(p, "sourceKey").Trim();
            string sourcePath = GetStr(p, "sourcePath").Trim();
            string sourceImage = GetStr(p, "sourceImage");
            if (sourceKey.Length > 0 && sourcePath.Length == 0 && sourceImage.Length == 0)
            {
                if (SourceCache.TryGetValue(sourceKey, out var cached)) return cached;
                throw new Exception("source_not_cached");
            }
            if (sourcePath.Length > 0)
            {
                string k = sourceKey.Length > 0 ? sourceKey : ("path:" + sourcePath);
                if (SourceCache.TryGetValue(k, out var cached)) return cached;
                return CacheSource(k, LoadFileMat(sourcePath));
            }
            if (sourceImage.Length > 0)
            {
                if (sourceKey.Length > 0 && SourceCache.TryGetValue(sourceKey, out var cached)) return cached;
                var mat = DecodeMat(sourceImage);
                if (sourceKey.Length > 0) return CacheSource(sourceKey, mat);
                owns = true;
                return new CachedImage { Bgr = mat };
            }
            throw new Exception("缺少源图像 (sourceKey / sourceImage / sourcePath)");
        }

        private static Mat ResolveCachedMat(string key, string b64, ImreadModes mode, string missingErr, out bool owns)
        {
            owns = false;
            if (string.IsNullOrEmpty(b64))
            {
                if (!string.IsNullOrEmpty(key) && TemplateCache.TryGetValue(key, out var cached)) return cached;
                if (!string.IsNullOrEmpty(key)) throw new Exception(missingErr);
                return null;
            }
            if (!string.IsNullOrEmpty(key) && TemplateCache.TryGetValue(key, out var hit)) return hit;
            var mat = DecodeMat(b64, mode);
            if (!string.IsNullOrEmpty(key))
            {
                long matBytes = mat.Total() * mat.ElemSize();
                TemplateCache[key] = mat;
                TemplateBytes[key] = matBytes;
                _totalTemplateBytes += matBytes;
                TemplateOrder.Enqueue(key);
                while (TemplateOrder.Count > 0 && !TemplateCache.ContainsKey(TemplateOrder.Peek()))
                    TemplateOrder.Dequeue();
                while (TemplateCache.Count > MaxTemplateCount || (TemplateCache.Count > 1 && _totalTemplateBytes > MaxTemplateBudgetBytes))
                {
                    if (TemplateOrder.Count == 0) break;
                    string old = TemplateOrder.Dequeue();
                    if (old == key) continue;
                    if (TemplateCache.TryGetValue(old, out var oldM)) { oldM.Dispose(); TemplateCache.Remove(old); }
                    if (TemplateBytes.TryGetValue(old, out long ob))
                    {
                        _totalTemplateBytes = Math.Max(0L, _totalTemplateBytes - ob);
                        TemplateBytes.Remove(old);
                    }
                }
                return mat;
            }
            owns = true;
            return mat;
        }

        /* ───────────────────── AutoMask (OpenCV) ───────────────────── */

        private static Mat BuildAutoMask(Mat bgr, JsonElement cfg)
        {
            int w = bgr.Width, h = bgr.Height;
            double cx = (w - 1) * 0.5, cy = (h - 1) * 0.5;
            double minDim = Math.Min(w, h);
            double innerRatio = cfg.ValueKind == JsonValueKind.Object ? GetDouble(cfg, "ringInnerRatio", 0.0) : 0.0;
            double outerRatio = cfg.ValueKind == JsonValueKind.Object ? GetDouble(cfg, "ringOuterRatio", 0.0) : 0.0;
            bool excludeBright = cfg.ValueKind != JsonValueKind.Object || GetBool(cfg, "excludeBright", true);
            bool excludeGold = cfg.ValueKind != JsonValueKind.Object || GetBool(cfg, "excludeGold", true);
            bool excludeDarkFog = cfg.ValueKind != JsonValueKind.Object || GetBool(cfg, "excludeDarkFog", true);

            double innerR2 = innerRatio > 0 ? (minDim * innerRatio) * (minDim * innerRatio) : -1.0;
            double outerR2 = outerRatio > 0 ? (minDim * outerRatio) * (minDim * outerRatio) : double.MaxValue;

            var ring = new Mat(h, w, MatType.CV_8UC1, Scalar.All(0));
            var bad = new Mat(h, w, MatType.CV_8UC1, Scalar.All(0));
            var indexer = bgr.GetGenericIndexer<Vec3b>();
            var rIdx = ring.GetGenericIndexer<byte>();
            var bIdx = bad.GetGenericIndexer<byte>();

            int ringCount = 0;
            for (int y = 0; y < h; y++)
            {
                double dy = y - cy;
                for (int x = 0; x < w; x++)
                {
                    double dx = x - cx;
                    double d2 = dx * dx + dy * dy;
                    if (d2 >= innerR2 && d2 <= outerR2)
                    {
                        rIdx[y, x] = 255;
                        ringCount++;
                    }
                    Vec3b px = indexer[y, x];
                    byte b = px.Item0, g = px.Item1, r = px.Item2;
                    int minC = Math.Min(r, Math.Min(g, b));
                    int maxC = Math.Max(r, Math.Max(g, b));
                    bool isGlyph = (excludeBright && minC > 212) || (excludeGold && r > 212 && g > 158 && b < 140);
                    bool isFog = excludeDarkFog && maxC < 58 && (maxC - minC) <= 24;
                    if (isGlyph || isFog) bIdx[y, x] = 255;
                }
            }

            int kSize = Math.Max(3, Math.Min(9, ((int)Math.Round(minDim * 0.03)) | 1));
            using var kernel = Cv2.GetStructuringElement(MorphShapes.Rect, new Size(kSize, kSize));
            using var dilated = new Mat();
            Cv2.Dilate(bad, dilated, kernel);
            using var notBad = new Mat();
            Cv2.BitwiseNot(dilated, notBad);
            var clean = new Mat();
            Cv2.BitwiseAnd(ring, notBad, clean);

            int active = Cv2.CountNonZero(clean);
            bad.Dispose();
            if (ringCount > 0 && active < (int)(ringCount * 0.18))
            {
                clean.Dispose();
                return ring;
            }
            ring.Dispose();
            return clean;
        }

        /* ───────────────────── MatchTemplate (OpenCV AVX2/FFT) ───────────────────── */

        private static object MatchTemplate(JsonElement p)
        {
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            bool ownsTpl = false, ownsMask = false;
            Mat tplMat = null, maskMat = null;
            try
            {
                string tplShm = GetStr(p, "templateShm").Trim();
                string tplKey = GetStr(p, "templateKey").Trim();
                string tplB64 = GetStr(p, "image");
                if (tplShm.Length > 0)
                {
                    tplMat = DecodeShmMat(tplShm);
                    ownsTpl = true;
                }
                else
                {
                    tplMat = ResolveCachedMat(tplKey, tplB64, ImreadModes.Color, "template_not_cached", out ownsTpl);
                }
                if (tplMat == null) throw new Exception("模板图片为空");

                string maskKey = GetStr(p, "maskKey").Trim();
                string maskB64 = GetStr(p, "mask");
                if (maskKey.Length > 0 || maskB64.Length > 0)
                {
                    maskMat = ResolveCachedMat(maskKey.Length > 0 ? ("mask:" + maskKey) : "", maskB64, ImreadModes.Grayscale, "mask_not_cached", out ownsMask);
                }

                double threshold = GetDouble(p, "threshold", 0.8);
                bool grayscale = GetBool(p, "grayscale", false);
                string feature = GetStr(p, "feature").Trim().ToLowerInvariant();
                if (feature.Length == 0) feature = grayscale ? "gray" : "color";
                int maxResults = Math.Max(1, Math.Min(20, GetInt(p, "maxResults", 1)));
                int minPeakDistance = GetInt(p, "minPeakDistance", 0);
                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);

                bool useAutoMask = false;
                JsonElement autoMaskCfg = default;
                if (HasProp(p, "autoMask"))
                {
                    autoMaskCfg = p.GetProperty("autoMask");
                    useAutoMask = autoMaskCfg.ValueKind == JsonValueKind.Object || (autoMaskCfg.ValueKind == JsonValueKind.True);
                }

                string scaleText = GetStr(p, "scales", "1.0");
                var scales = new SortedSet<double>(Comparer<double>.Create((a, b) => b.CompareTo(a)));
                foreach (var part in scaleText.Split(new[] { ',', ';', ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    if (double.TryParse(part, out double s) && s > 0.05 && s <= 4.0) scales.Add(s);
                }
                if (scales.Count == 0) scales.Add(1.0);

                // Fast path: for local ROI gradient search on a large map, compute Sobel ONLY on the ROI
                // instead of filtering the entire 4096x4096 source image!
                Mat srcRoi;
                bool ownsSrcRoi = false;
                bool isSmallRoi = (long)region.Width * region.Height * 4 < (long)srcEntry.Bgr.Width * srcEntry.Bgr.Height;
                if (feature == "gradient" && isSmallRoi && srcEntry.Gradient == null)
                {
                    using var bgrRoi = new Mat(srcEntry.Bgr, region);
                    using var grayRoi = new Mat();
                    Cv2.CvtColor(bgrRoi, grayRoi, ColorConversionCodes.BGR2GRAY);
                    using var gx = new Mat();
                    using var gy = new Mat();
                    using var mag = new Mat();
                    Cv2.Sobel(grayRoi, gx, MatType.CV_32F, 1, 0, 3);
                    Cv2.Sobel(grayRoi, gy, MatType.CV_32F, 0, 1, 3);
                    Cv2.Magnitude(gx, gy, mag);
                    srcRoi = new Mat();
                    mag.ConvertTo(srcRoi, MatType.CV_8U, 0.5);
                    ownsSrcRoi = true;
                }
                else if (feature == "gray" && isSmallRoi && srcEntry.Gray == null)
                {
                    using var bgrRoi = new Mat(srcEntry.Bgr, region);
                    srcRoi = new Mat();
                    Cv2.CvtColor(bgrRoi, srcRoi, ColorConversionCodes.BGR2GRAY);
                    ownsSrcRoi = true;
                }
                else
                {
                    Mat fullSrcFeat = srcEntry.GetFeature(feature);
                    srcRoi = new Mat(fullSrcFeat, region);
                    ownsSrcRoi = true;
                }
                using (srcRoi)
                {
                Mat baseAutoMask = useAutoMask ? BuildAutoMask(tplMat, autoMaskCfg) : null;
                var allHits = new List<Dictionary<string, object>>();
                var scaleSecondPeak = new Dictionary<double, double>();

                try
                {
                foreach (double scale in scales)
                {
                    Mat scaledBgr = null;
                    Mat scaledFeat = null;
                    Mat scaledMask = null;
                    try
                    {
                        if (Math.Abs(scale - 1.0) < 0.001)
                        {
                            scaledBgr = tplMat;
                        }
                        else
                        {
                            int nw = Math.Max(1, (int)Math.Round(tplMat.Width * scale));
                            int nh = Math.Max(1, (int)Math.Round(tplMat.Height * scale));
                            scaledBgr = new Mat();
                            Cv2.Resize(tplMat, scaledBgr, new Size(nw, nh), 0, 0, scale < 1.0 ? InterpolationFlags.Area : InterpolationFlags.Linear);
                        }
                        if (scaledBgr.Width > srcRoi.Width || scaledBgr.Height > srcRoi.Height) continue;

                        if (feature == "color")
                        {
                            scaledFeat = scaledBgr;
                        }
                        else
                        {
                            var g = new Mat();
                            Cv2.CvtColor(scaledBgr, g, ColorConversionCodes.BGR2GRAY);
                            if (feature == "gradient")
                            {
                                using var gx = new Mat();
                                using var gy = new Mat();
                                using var mag = new Mat();
                                Cv2.Sobel(g, gx, MatType.CV_32F, 1, 0, 3);
                                Cv2.Sobel(g, gy, MatType.CV_32F, 0, 1, 3);
                                Cv2.Magnitude(gx, gy, mag);
                                scaledFeat = new Mat();
                                mag.ConvertTo(scaledFeat, MatType.CV_8U, 0.5);
                                g.Dispose();
                            }
                            else
                            {
                                scaledFeat = g;
                            }
                        }

                        if (maskMat != null)
                        {
                            var resized = new Mat();
                            if (maskMat.Width == scaledBgr.Width && maskMat.Height == scaledBgr.Height)
                                maskMat.CopyTo(resized);
                            else
                                Cv2.Resize(maskMat, resized, new Size(scaledBgr.Width, scaledBgr.Height), 0, 0, InterpolationFlags.Nearest);
                            Cv2.Threshold(resized, resized, 127, 255, ThresholdTypes.Binary);
                            scaledMask = resized;
                        }
                        if (baseAutoMask != null)
                        {
                            var autoM = new Mat();
                            if (baseAutoMask.Width == scaledBgr.Width && baseAutoMask.Height == scaledBgr.Height)
                                baseAutoMask.CopyTo(autoM);
                            else
                                Cv2.Resize(baseAutoMask, autoM, new Size(scaledBgr.Width, scaledBgr.Height), 0, 0, InterpolationFlags.Nearest);
                            Cv2.Threshold(autoM, autoM, 127, 255, ThresholdTypes.Binary);
                            if (scaledMask == null) scaledMask = autoM;
                            else
                            {
                                Cv2.BitwiseAnd(scaledMask, autoM, scaledMask);
                                autoM.Dispose();
                            }
                        }

                        using var resMap = new Mat();
                        if (scaledMask != null && Cv2.CountNonZero(scaledMask) >= 4)
                        {
                            if (feature == "color")
                            {
                                using var mask3 = new Mat();
                                Cv2.CvtColor(scaledMask, mask3, ColorConversionCodes.GRAY2BGR);
                                Cv2.MatchTemplate(srcRoi, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed, mask3);
                            }
                            else
                            {
                                Cv2.MatchTemplate(srcRoi, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed, scaledMask);
                            }
                        }
                        else
                        {
                            Cv2.MatchTemplate(srcRoi, scaledFeat, resMap, TemplateMatchModes.CCoeffNormed);
                        }

                        // Replace NaN/Inf with -1
                        Cv2.PatchNaNs(resMap, -1.0);
                        int peakDist = minPeakDistance > 0 ? minPeakDistance : Math.Max(4, Math.Min(scaledBgr.Width, scaledBgr.Height) / 2);

                        // Extract top peaks + distinct second peak for this scale's margin
                        int picks = Math.Max(maxResults + 1, 2);
                        int scaleHits = 0;
                        double thisScaleSecond = -1.0;
                        for (int k = 0; k < picks; k++)
                        {
                            Cv2.MinMaxLoc(resMap, out _, out double maxVal, out _, out Point maxLoc);
                            if (double.IsNaN(maxVal) || double.IsInfinity(maxVal) || maxVal < -0.5) break;
                            if (k == 1 && maxVal > thisScaleSecond) thisScaleSecond = maxVal;
                            if (maxVal >= threshold && scaleHits < Math.Max(maxResults, 2))
                            {
                                scaleHits++;
                                allHits.Add(new Dictionary<string, object>
                                {
                                    { "x", region.X + maxLoc.X },
                                    { "y", region.Y + maxLoc.Y },
                                    { "centerX", region.X + maxLoc.X + scaledBgr.Width / 2 },
                                    { "centerY", region.Y + maxLoc.Y + scaledBgr.Height / 2 },
                                    { "width", scaledBgr.Width },
                                    { "height", scaledBgr.Height },
                                    { "score", Math.Round(Math.Min(1.0, maxVal), 4) },
                                    { "scale", scale },
                                });
                            }
                            int x0 = Math.Max(0, maxLoc.X - peakDist);
                            int y0 = Math.Max(0, maxLoc.Y - peakDist);
                            int x1 = Math.Min(resMap.Width - 1, maxLoc.X + peakDist);
                            int y1 = Math.Min(resMap.Height - 1, maxLoc.Y + peakDist);
                            using var suppress = new Mat(resMap, new Rect(x0, y0, x1 - x0 + 1, y1 - y0 + 1));
                            suppress.SetTo(Scalar.All(-1.0));
                            if (maxVal < threshold && k >= 1) break;
                        }
                        scaleSecondPeak[scale] = thisScaleSecond;
                    }
                    finally
                    {
                        scaledMask?.Dispose();
                        if (scaledFeat != null && !ReferenceEquals(scaledFeat, scaledBgr)) scaledFeat.Dispose();
                        if (scaledBgr != null && !ReferenceEquals(scaledBgr, tplMat)) scaledBgr.Dispose();
                    }
                }
                }
                finally
                {
                    baseAutoMask?.Dispose();
                }

                allHits.Sort((a, b) => Convert.ToDouble(b["score"]).CompareTo(Convert.ToDouble(a["score"])));
                var dedup = new List<Dictionary<string, object>>();
                foreach (var h in allHits)
                {
                    int hx = Convert.ToInt32(h["x"]), hy = Convert.ToInt32(h["y"]);
                    int hw = Convert.ToInt32(h["width"]), hh = Convert.ToInt32(h["height"]);
                    int dist = minPeakDistance > 0 ? minPeakDistance : Math.Max(2, Math.Min(hw, hh) / 3);
                    bool overlap = dedup.Any(d => Math.Abs(Convert.ToInt32(d["x"]) - hx) < dist && Math.Abs(Convert.ToInt32(d["y"]) - hy) < dist);
                    if (overlap) continue;
                    dedup.Add(h);
                    if (dedup.Count >= maxResults) break;
                }

                var best = dedup.Count > 0 ? dedup[0] : null;
                double topScore = best != null ? Convert.ToDouble(best["score"]) : 0.0;
                double winSec = (best != null && scaleSecondPeak.TryGetValue(Convert.ToDouble(best["scale"]), out double ws)) ? ws : -1.0;
                double sec = dedup.Count > 1 ? Math.Max(winSec, Convert.ToDouble(dedup[1]["score"])) : winSec;
                double margin = best != null ? Math.Round(Math.Max(0.0, topScore - Math.Max(0.0, sec)), 4) : 0.0;

                return new Dictionary<string, object>
                {
                    { "found", best != null },
                    { "count", dedup.Count },
                    { "x", best != null ? best["x"] : 0 },
                    { "y", best != null ? best["y"] : 0 },
                    { "centerX", best != null ? best["centerX"] : 0 },
                    { "centerY", best != null ? best["centerY"] : 0 },
                    { "width", best != null ? best["width"] : 0 },
                    { "height", best != null ? best["height"] : 0 },
                    { "score", topScore },
                    { "margin", margin },
                    { "scale", best != null ? best["scale"] : 1.0 },
                    { "backend", "pro" },
                    { "all", dedup },
                };
                }
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
                if (ownsTpl) tplMat?.Dispose();
                if (ownsMask) maskMat?.Dispose();
            }
        }

        /* ───────────────────── HSV Blob & PCA Heading (OpenCV) ───────────────────── */

        private static object HsvBlobAnalyze(JsonElement p)
        {
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            try
            {
                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);
                string space = GetStr(p, "hsvSpace", "deg").Trim().ToLowerInvariant();
                bool isOpenCv = space == "opencv" || space == "cv";

                double hMin = GetDouble(p, "hMin", 0);
                double hMax = GetDouble(p, "hMax", isOpenCv ? 180 : 360);
                double sMin = GetDouble(p, "sMin", 0);
                double sMax = GetDouble(p, "sMax", isOpenCv ? 255 : 100);
                double vMin = GetDouble(p, "vMin", 0);
                double vMax = GetDouble(p, "vMax", isOpenCv ? 255 : 100);
                if (!isOpenCv)
                {
                    hMin *= 0.5; hMax *= 0.5;
                    sMin *= 2.55; sMax *= 2.55;
                    vMin *= 2.55; vMax *= 2.55;
                }

                int minArea = Math.Max(1, GetInt(p, "minArea", 10));
                int maxArea = Math.Max(0, GetInt(p, "maxArea", 0));
                int maxBlobs = Math.Max(1, Math.Min(100, GetInt(p, "maxBlobs", 10)));
                bool computeHeading = GetBool(p, "computeHeading", true);
                string sortBy = GetStr(p, "sortBy").Trim().ToLowerInvariant();
                bool hasNear = HasProp(p, "nearX") && HasProp(p, "nearY");
                double nearX = hasNear ? GetDouble(p, "nearX", region.Width * 0.5) : region.Width * 0.5;
                double nearY = hasNear ? GetDouble(p, "nearY", region.Height * 0.5) : region.Height * 0.5;

                using var roi = new Mat(srcEntry.Bgr, region);
                using var hsv = new Mat();
                Cv2.CvtColor(roi, hsv, ColorConversionCodes.BGR2HSV);
                using var mask = new Mat();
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

                int matchedPixels = Cv2.CountNonZero(mask);
                int totalPx = region.Width * region.Height;
                using var labels = new Mat();
                using var stats = new Mat();
                using var centroids = new Mat();
                int numLabels = Cv2.ConnectedComponentsWithStats(mask, labels, stats, centroids, PixelConnectivity.Connectivity8);

                var lIdx = labels.GetGenericIndexer<int>();
                var blobs = new List<Dictionary<string, object>>();

                for (int i = 1; i < numLabels; i++)
                {
                    int area = stats.At<int>(i, (int)ConnectedComponentsTypes.Area);
                    if (area < minArea) continue;
                    if (maxArea > 0 && area > maxArea) continue;

                    int bx = stats.At<int>(i, (int)ConnectedComponentsTypes.Left);
                    int by = stats.At<int>(i, (int)ConnectedComponentsTypes.Top);
                    int bw = stats.At<int>(i, (int)ConnectedComponentsTypes.Width);
                    int bh = stats.At<int>(i, (int)ConnectedComponentsTypes.Height);
                    double cx = centroids.At<double>(i, 0);
                    double cy = centroids.At<double>(i, 1);

                    double angleDeg = 0.0, eigenRatio = 1.0, asymmetry = 0.0;
                    bool headingValid = false;

                    if (computeHeading && area >= 5)
                    {
                        double cxx = 0, cxy = 0, cyy = 0;
                        var pxList = new List<(double x, double y)>(area);
                        for (int yy = by; yy < by + bh; yy++)
                        {
                            for (int xx = bx; xx < bx + bw; xx++)
                            {
                                if (lIdx[yy, xx] != i) continue;
                                double ux = xx - cx, uy = yy - cy;
                                cxx += ux * ux; cxy += ux * uy; cyy += uy * uy;
                                pxList.Add((ux, uy));
                            }
                        }
                        double trace = cxx + cyy;
                        double diff = cxx - cyy;
                        double disc = Math.Sqrt(Math.Max(0.0, diff * diff + 4.0 * cxy * cxy));
                        double l1 = 0.5 * (trace + disc);
                        double l2 = 0.5 * (trace - disc);
                        eigenRatio = l2 > 1e-6 ? (l1 / l2) : (l1 > 1e-6 ? 999.0 : 1.0);
                        double ax = Math.Abs(cxy) > 1e-9 ? (l1 - cyy) : (cxx >= cyy ? 1.0 : 0.0);
                        double ay = Math.Abs(cxy) > 1e-9 ? cxy : (cxx >= cyy ? 0.0 : 1.0);
                        double norm = Math.Sqrt(ax * ax + ay * ay);
                        if (norm > 1e-9)
                        {
                            ax /= norm; ay /= norm;
                            double minProj = double.MaxValue, maxProj = double.MinValue;
                            double m3 = 0.0;
                            foreach (var pt in pxList)
                            {
                                double pr = pt.x * ax + pt.y * ay;
                                if (pr < minProj) minProj = pr;
                                if (pr > maxProj) maxProj = pr;
                                m3 += pr * pr * pr;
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
                                ax = -ax; ay = -ay;
                            }
                            double deg = Math.Atan2(ax, -ay) * (180.0 / Math.PI);
                            angleDeg = ((deg % 360.0) + 360.0) % 360.0;
                            double minEig = GetDouble(p, "minEigenRatio", 1.2);
                            double minAsym = GetDouble(p, "minAsymmetry", 0.06);
                            headingValid = eigenRatio >= minEig && (asymmetry >= minAsym || Math.Abs(skew) >= 0.08);
                        }
                    }

                    double dist = Math.Sqrt((cx - nearX) * (cx - nearX) + (cy - nearY) * (cy - nearY));
                    blobs.Add(new Dictionary<string, object>
                    {
                        { "area", area },
                        { "x", Math.Round(region.X + cx, 2) },
                        { "y", Math.Round(region.Y + cy, 2) },
                        { "localX", Math.Round(cx, 2) },
                        { "localY", Math.Round(cy, 2) },
                        { "bbox", new Dictionary<string, object> { { "x", region.X + bx }, { "y", region.Y + by }, { "width", bw }, { "height", bh } } },
                        { "angleDeg", Math.Round(angleDeg, 2) },
                        { "eigenRatio", Math.Round(eigenRatio, 3) },
                        { "asymmetry", Math.Round(asymmetry, 3) },
                        { "headingValid", headingValid },
                        { "distToNear", Math.Round(dist, 2) },
                    });
                }

                if (sortBy == "near" || (sortBy.Length == 0 && hasNear))
                    blobs.Sort((a, b) => Convert.ToDouble(a["distToNear"]).CompareTo(Convert.ToDouble(b["distToNear"])));
                else
                    blobs.Sort((a, b) => Convert.ToInt32(b["area"]).CompareTo(Convert.ToInt32(a["area"])));

                if (blobs.Count > maxBlobs) blobs.RemoveRange(maxBlobs, blobs.Count - maxBlobs);
                var best = blobs.Count > 0 ? blobs[0] : null;
                return new Dictionary<string, object>
                {
                    { "found", best != null },
                    { "matchedPixels", matchedPixels },
                    { "ratio", totalPx > 0 ? Math.Round((double)matchedPixels / totalPx, 6) : 0.0 },
                    { "count", blobs.Count },
                    { "x", best != null ? best["x"] : 0.0 },
                    { "y", best != null ? best["y"] : 0.0 },
                    { "area", best != null ? best["area"] : 0 },
                    { "angleDeg", best != null ? best["angleDeg"] : 0.0 },
                    { "headingValid", best != null ? best["headingValid"] : false },
                    { "best", best },
                    { "blobs", blobs },
                    { "backend", "pro" },
                };
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
            }
        }

        /* ───────────────────── ORB / AKAZE Rotation+Scale Invariant Feature Match ───────────────────── */

        private static object FeatureMatch(JsonElement p)
        {
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            bool ownsTpl = false;
            Mat tplMat = null;
            try
            {
                string tplShm = GetStr(p, "templateShm").Trim();
                string tplKey = GetStr(p, "templateKey").Trim();
                string tplB64 = GetStr(p, "image");
                if (tplShm.Length > 0)
                {
                    using var bgrTpl = DecodeShmMat(tplShm);
                    tplMat = new Mat();
                    Cv2.CvtColor(bgrTpl, tplMat, ColorConversionCodes.BGR2GRAY);
                    ownsTpl = true;
                }
                else
                {
                    tplMat = ResolveCachedMat(tplKey, tplB64, ImreadModes.Grayscale, "template_not_cached", out ownsTpl);
                }
                if (tplMat == null) throw new Exception("feature_match 缺少模板图");

                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);
                string algo = GetStr(p, "algorithm", "orb").Trim().ToLowerInvariant();
                int maxFeatures = Math.Max(100, Math.Min(5000, GetInt(p, "maxFeatures", 1200)));
                double ratioTest = Math.Max(0.4, Math.Min(0.95, GetDouble(p, "ratioTest", 0.75)));
                int minInliers = Math.Max(4, GetInt(p, "minInliers", 10));

                Mat srcGrayFull = srcEntry.GetFeature("gray");
                using var srcGray = new Mat(srcGrayFull, region);

                Feature2D detector = algo == "akaze" ? (Feature2D)AKAZE.Create() : ORB.Create(maxFeatures);
                using (detector)
                using (var descTpl = new Mat())
                using (var descSrc = new Mat())
                {
                    detector.DetectAndCompute(tplMat, null, out KeyPoint[] kpTpl, descTpl);
                    detector.DetectAndCompute(srcGray, null, out KeyPoint[] kpSrc, descSrc);

                    if (descTpl.Empty() || descSrc.Empty() || kpTpl.Length < 4 || kpSrc.Length < 4)
                    {
                        return new Dictionary<string, object>
                        {
                            { "found", false }, { "algorithm", algo },
                            { "keypointsTemplate", kpTpl.Length }, { "keypointsSource", kpSrc.Length },
                            { "goodMatches", 0 }, { "inliers", 0 }, { "backend", "pro" },
                        };
                    }

                    using var matcher = new BFMatcher(NormTypes.Hamming, crossCheck: false);
                    DMatch[][] knn = matcher.KnnMatch(descTpl, descSrc, 2);
                    var good = new List<DMatch>();
                    foreach (var pair in knn)
                    {
                        if (pair.Length >= 2 && pair[0].Distance < ratioTest * pair[1].Distance)
                            good.Add(pair[0]);
                    }

                    if (good.Count < minInliers)
                    {
                        return new Dictionary<string, object>
                        {
                            { "found", false }, { "algorithm", algo },
                            { "keypointsTemplate", kpTpl.Length }, { "keypointsSource", kpSrc.Length },
                            { "goodMatches", good.Count }, { "inliers", 0 }, { "backend", "pro" },
                        };
                    }

                    var ptsTpl = good.Select(m => kpTpl[m.QueryIdx].Pt).ToArray();
                    var ptsSrc = good.Select(m => kpSrc[m.TrainIdx].Pt).ToArray();
                    using var mTpl = InputArray.Create(ptsTpl);
                    using var mSrc = InputArray.Create(ptsSrc);
                    using var inlierMask = new Mat();
                    using var H = Cv2.FindHomography(mTpl, mSrc, HomographyMethods.Ransac, 5.0, inlierMask);

                    int inliers = inlierMask.Empty() ? 0 : Cv2.CountNonZero(inlierMask);
                    if (H == null || H.Empty() || inliers < minInliers)
                    {
                        return new Dictionary<string, object>
                        {
                            { "found", false }, { "algorithm", algo },
                            { "keypointsTemplate", kpTpl.Length }, { "keypointsSource", kpSrc.Length },
                            { "goodMatches", good.Count }, { "inliers", inliers }, { "backend", "pro" },
                        };
                    }

                    var tplCorners = new[]
                    {
                        new Point2f(0, 0),
                        new Point2f(tplMat.Width, 0),
                        new Point2f(tplMat.Width, tplMat.Height),
                        new Point2f(0, tplMat.Height),
                    };
                    Point2f[] dstCorners = Cv2.PerspectiveTransform(tplCorners, H);
                    double cx = dstCorners.Average(c => c.X) + region.X;
                    double cy = dstCorners.Average(c => c.Y) + region.Y;
                    double topDx = dstCorners[1].X - dstCorners[0].X;
                    double topDy = dstCorners[1].Y - dstCorners[0].Y;
                    double scale = Math.Sqrt(topDx * topDx + topDy * topDy) / Math.Max(1.0, tplMat.Width);
                    double angleDeg = ((Math.Atan2(topDy, topDx) * 180.0 / Math.PI) % 360.0 + 360.0) % 360.0;

                    return new Dictionary<string, object>
                    {
                        { "found", true },
                        { "algorithm", algo },
                        { "keypointsTemplate", kpTpl.Length },
                        { "keypointsSource", kpSrc.Length },
                        { "goodMatches", good.Count },
                        { "inliers", inliers },
                        { "score", Math.Round(Math.Min(1.0, (double)inliers / Math.Max(1, good.Count)), 4) },
                        { "centerX", Math.Round(cx, 2) },
                        { "centerY", Math.Round(cy, 2) },
                        { "scale", Math.Round(scale, 4) },
                        { "angleDeg", Math.Round(angleDeg, 2) },
                        { "corners", dstCorners.Select(c => new[] { Math.Round(c.X + region.X, 1), Math.Round(c.Y + region.Y, 1) }).ToArray() },
                        { "backend", "pro" },
                    };
                }
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
                if (ownsTpl) tplMat?.Dispose();
            }
        }

        /* ───────────────────── ONNX Runtime YOLO Object Detection ───────────────────── */

        private static readonly object OnnxProviderLock = new object();
        private static readonly Dictionary<string, Dictionary<string, object>> ActiveOnnxProviders = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);

        internal static string GetOnnxEpPreference()
        {
            string raw = (Environment.GetEnvironmentVariable("MEO_ONNX_EP") ?? "auto").Trim().ToLowerInvariant();
            if (raw == "cpu" || raw == "dml" || raw == "directml" || raw == "auto") return raw == "directml" ? "dml" : raw;
            return "auto";
        }

        internal static Dictionary<string, object> GetActiveOnnxProvidersSnapshot()
        {
            lock (OnnxProviderLock)
            {
                var snap = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                foreach (var kv in ActiveOnnxProviders) snap[kv.Key] = kv.Value;
                return snap;
            }
        }

        internal static (InferenceSession session, string provider, string fallbackReason) CreateOnnxSession(string modelPath, bool preferGpu = true)
        {
            string pref = GetOnnxEpPreference();
            string dmlErr = "";
            if (preferGpu && pref != "cpu")
            {
                try
                {
                    var dmlOpts = new SessionOptions
                    {
                        GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                        EnableMemoryPattern = false,
                        ExecutionMode = ExecutionMode.ORT_SEQUENTIAL,
                    };
                    dmlOpts.AppendExecutionProvider_DML(0);
                    var dmlSess = new InferenceSession(modelPath, dmlOpts);
                    lock (OnnxProviderLock)
                    {
                        ActiveOnnxProviders[Path.GetFileName(modelPath)] = new Dictionary<string, object>
                        {
                            { "provider", "DirectML" },
                            { "path", modelPath },
                            { "fallbackReason", "" },
                        };
                    }
                    return (dmlSess, "DirectML", "");
                }
                catch (Exception ex)
                {
                    dmlErr = ex.Message;
                    if (pref == "dml") throw new Exception("DirectML GPU 初始化失败（MEO_ONNX_EP=dml）: " + ex.Message, ex);
                }
            }

            var cpuOpts = new SessionOptions
            {
                GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL,
                IntraOpNumThreads = Math.Max(1, Math.Min(6, Environment.ProcessorCount / 2)),
            };
            var cpuSess = new InferenceSession(modelPath, cpuOpts);
            lock (OnnxProviderLock)
            {
                ActiveOnnxProviders[Path.GetFileName(modelPath)] = new Dictionary<string, object>
                {
                    { "provider", "CPU" },
                    { "path", modelPath },
                    { "fallbackReason", dmlErr },
                };
            }
            return (cpuSess, "CPU", dmlErr);
        }

        private static InferenceSession GetOrLoadOnnx(string modelPath)
        {
            if (string.IsNullOrWhiteSpace(modelPath) || !File.Exists(modelPath))
                throw new Exception("ONNX 模型文件不存在: " + modelPath);
            if (OnnxCache.TryGetValue(modelPath, out var existing)) return existing;
            var (sess, _, _) = CreateOnnxSession(modelPath, true);
            OnnxCache[modelPath] = sess;
            OnnxOrder.Enqueue(modelPath);
            while (OnnxOrder.Count > 6)
            {
                string old = OnnxOrder.Dequeue();
                if (OnnxCache.TryGetValue(old, out var s)) { s.Dispose(); OnnxCache.Remove(old); }
            }
            return sess;
        }

        private sealed class DetBox
        {
            public int ClassId;
            public double Score;
            public double X1, Y1, X2, Y2;
        }

        private static double Iou(DetBox a, DetBox b)
        {
            double xx1 = Math.Max(a.X1, b.X1), yy1 = Math.Max(a.Y1, b.Y1);
            double xx2 = Math.Min(a.X2, b.X2), yy2 = Math.Min(a.Y2, b.Y2);
            double inter = Math.Max(0, xx2 - xx1) * Math.Max(0, yy2 - yy1);
            double areaA = Math.Max(0, a.X2 - a.X1) * Math.Max(0, a.Y2 - a.Y1);
            double areaB = Math.Max(0, b.X2 - b.X1) * Math.Max(0, b.Y2 - b.Y1);
            double union = areaA + areaB - inter;
            return union > 1e-6 ? inter / union : 0.0;
        }

        private static object DetectOnnx(JsonElement p)
        {
            var srcEntry = ResolveSource(p, out bool ownsSrc);
            try
            {
                string modelPath = GetStr(p, "modelPath").Trim();
                double confThreshold = Math.Max(0.01, Math.Min(0.99, GetDouble(p, "confidence", 0.35)));
                double iouThreshold = Math.Max(0.05, Math.Min(0.95, GetDouble(p, "iou", 0.45)));
                int maxBoxes = Math.Max(1, Math.Min(200, GetInt(p, "maxResults", 50)));
                Rect region = ParseRegion(GetStr(p, "region"), srcEntry.Bgr.Width, srcEntry.Bgr.Height);

                var labels = new List<string>();
                if (HasProp(p, "labels") && p.GetProperty("labels").ValueKind == JsonValueKind.Array)
                {
                    foreach (var el in p.GetProperty("labels").EnumerateArray())
                        labels.Add(el.GetString() ?? "");
                }

                var session = GetOrLoadOnnx(modelPath);
                var inputMeta = session.InputMetadata.First();
                string inputName = inputMeta.Key;
                int[] dims = inputMeta.Value.Dimensions;
                int inH = (dims.Length >= 4 && dims[2] > 0) ? dims[2] : GetInt(p, "imgSize", 640);
                int inW = (dims.Length >= 4 && dims[3] > 0) ? dims[3] : GetInt(p, "imgSize", 640);

                using var roi = new Mat(srcEntry.Bgr, region);
                // Letterbox resize preserving aspect ratio
                double r = Math.Min((double)inW / roi.Width, (double)inH / roi.Height);
                int newW = Math.Max(1, (int)Math.Round(roi.Width * r));
                int newH = Math.Max(1, (int)Math.Round(roi.Height * r));
                int padX = (inW - newW) / 2;
                int padY = (inH - newH) / 2;

                using var resized = new Mat();
                Cv2.Resize(roi, resized, new Size(newW, newH));
                using var canvas = new Mat(inH, inW, MatType.CV_8UC3, new Scalar(114, 114, 114));
                using (var dstRoi = new Mat(canvas, new Rect(padX, padY, newW, newH)))
                {
                    resized.CopyTo(dstRoi);
                }

                var tensor = new DenseTensor<float>(new[] { 1, 3, inH, inW });
                var cIdx = canvas.GetGenericIndexer<Vec3b>();
                for (int y = 0; y < inH; y++)
                {
                    for (int x = 0; x < inW; x++)
                    {
                        Vec3b px = cIdx[y, x];
                        tensor[0, 0, y, x] = px.Item2 / 255.0f; // R
                        tensor[0, 1, y, x] = px.Item1 / 255.0f; // G
                        tensor[0, 2, y, x] = px.Item0 / 255.0f; // B
                    }
                }

                using var results = session.Run(new[] { NamedOnnxValue.CreateFromTensor(inputName, tensor) });
                var outTensor = results.First().AsTensor<float>();
                int[] outDims = outTensor.Dimensions.ToArray();
                var rawBoxes = new List<DetBox>();

                // Auto-detect YOLOv8/v11 [1, 4+C, N] vs YOLOv5 [1, N, 5+C]
                if (outDims.Length == 3 && outDims[1] < outDims[2] && outDims[1] >= 5)
                {
                    int attrs = outDims[1];
                    int numAnchors = outDims[2];
                    int numClasses = attrs - 4;
                    for (int i = 0; i < numAnchors; i++)
                    {
                        float bestScore = 0;
                        int bestCls = 0;
                        for (int c = 0; c < numClasses; c++)
                        {
                            float s = outTensor[0, 4 + c, i];
                            if (s > bestScore) { bestScore = s; bestCls = c; }
                        }
                        if (bestScore < confThreshold) continue;
                        float cx = outTensor[0, 0, i], cy = outTensor[0, 1, i];
                        float bw = outTensor[0, 2, i], bh = outTensor[0, 3, i];
                        rawBoxes.Add(new DetBox
                        {
                            ClassId = bestCls,
                            Score = bestScore,
                            X1 = (cx - bw * 0.5 - padX) / r,
                            Y1 = (cy - bh * 0.5 - padY) / r,
                            X2 = (cx + bw * 0.5 - padX) / r,
                            Y2 = (cy + bh * 0.5 - padY) / r,
                        });
                    }
                }
                else if (outDims.Length == 3 && outDims[2] >= 6)
                {
                    int numAnchors = outDims[1];
                    int attrs = outDims[2];
                    int numClasses = attrs - 5;
                    for (int i = 0; i < numAnchors; i++)
                    {
                        float obj = outTensor[0, i, 4];
                        if (obj < confThreshold) continue;
                        float bestScore = 0;
                        int bestCls = 0;
                        for (int c = 0; c < numClasses; c++)
                        {
                            float s = obj * outTensor[0, i, 5 + c];
                            if (s > bestScore) { bestScore = s; bestCls = c; }
                        }
                        if (bestScore < confThreshold) continue;
                        float cx = outTensor[0, i, 0], cy = outTensor[0, i, 1];
                        float bw = outTensor[0, i, 2], bh = outTensor[0, i, 3];
                        rawBoxes.Add(new DetBox
                        {
                            ClassId = bestCls,
                            Score = bestScore,
                            X1 = (cx - bw * 0.5 - padX) / r,
                            Y1 = (cy - bh * 0.5 - padY) / r,
                            X2 = (cx + bw * 0.5 - padX) / r,
                            Y2 = (cy + bh * 0.5 - padY) / r,
                        });
                    }
                }

                rawBoxes.Sort((a, b) => b.Score.CompareTo(a.Score));
                var kept = new List<DetBox>();
                foreach (var b in rawBoxes)
                {
                    bool sup = kept.Any(k => k.ClassId == b.ClassId && Iou(k, b) > iouThreshold);
                    if (sup) continue;
                    kept.Add(b);
                    if (kept.Count >= maxBoxes) break;
                }

                var boxesOut = kept.Select(b =>
                {
                    double x1 = Math.Max(0, Math.Min(roi.Width, b.X1)) + region.X;
                    double y1 = Math.Max(0, Math.Min(roi.Height, b.Y1)) + region.Y;
                    double x2 = Math.Max(0, Math.Min(roi.Width, b.X2)) + region.X;
                    double y2 = Math.Max(0, Math.Min(roi.Height, b.Y2)) + region.Y;
                    double bw = Math.Max(0, x2 - x1), bh = Math.Max(0, y2 - y1);
                    string lbl = (b.ClassId >= 0 && b.ClassId < labels.Count) ? labels[b.ClassId] : ("class_" + b.ClassId);
                    return new Dictionary<string, object>
                    {
                        { "classId", b.ClassId },
                        { "label", lbl },
                        { "score", Math.Round(b.Score, 4) },
                        { "x", Math.Round(x1, 1) },
                        { "y", Math.Round(y1, 1) },
                        { "width", Math.Round(bw, 1) },
                        { "height", Math.Round(bh, 1) },
                        { "centerX", Math.Round(x1 + bw * 0.5, 1) },
                        { "centerY", Math.Round(y1 + bh * 0.5, 1) },
                    };
                }).ToList();

                return new Dictionary<string, object>
                {
                    { "found", boxesOut.Count > 0 },
                    { "count", boxesOut.Count },
                    { "boxes", boxesOut },
                    { "modelInput", new[] { inW, inH } },
                    { "backend", "pro" },
                };
            }
            finally
            {
                if (ownsSrc) srcEntry?.Dispose();
            }
        }

        /* ───────────────────── Tile Stitch & Multi-Level Pyramid Builder ───────────────────── */

        private static object BuildPyramid(JsonElement p)
        {
            string sourcePath = GetStr(p, "sourcePath").Trim();
            string tilesDir = GetStr(p, "tilesDir").Trim();
            string outputDir = GetStr(p, "outputDir").Trim();
            string prefix = GetStr(p, "prefix", "map").Trim();
            if (outputDir.Length == 0) throw new Exception("build_pyramid 缺少 outputDir");
            Directory.CreateDirectory(outputDir);

            var factors = new List<int>();
            if (HasProp(p, "factors") && p.GetProperty("factors").ValueKind == JsonValueKind.Array)
            {
                foreach (var el in p.GetProperty("factors").EnumerateArray())
                {
                    if (el.TryGetInt32(out int f) && f >= 1 && f <= 32) factors.Add(f);
                }
            }
            if (factors.Count == 0) { factors.Add(2); factors.Add(8); }

            Mat canvas = null;
            try
            {
                if (sourcePath.Length > 0)
                {
                    canvas = LoadFileMat(sourcePath, ImreadModes.Color);
                }
                else if (tilesDir.Length > 0 && Directory.Exists(tilesDir))
                {
                    int canvasSize = Math.Max(256, Math.Min(16384, GetInt(p, "canvasSize", 8192)));
                    int tileSize = Math.Max(64, Math.Min(1024, GetInt(p, "tileSize", 256)));
                    int tileOffset = GetInt(p, "tileOffset", canvasSize / (2 * tileSize));
                    canvas = new Mat(canvasSize, canvasSize, MatType.CV_8UC3, Scalar.All(0));
                    int loadedTiles = 0;
                    foreach (var file in Directory.EnumerateFiles(tilesDir, "*.png"))
                    {
                        string stem = Path.GetFileNameWithoutExtension(file);
                        var parts = stem.Split('_');
                        if (parts.Length != 2) continue;
                        if (!int.TryParse(parts[0], out int tx) || !int.TryParse(parts[1], out int ty)) continue;
                        int px = (tx + tileOffset) * tileSize;
                        int py = (ty + tileOffset) * tileSize;
                        if (px < 0 || py < 0 || px + tileSize > canvasSize || py + tileSize > canvasSize) continue;
                        try
                        {
                            using var tile = LoadFileMat(file, ImreadModes.Color);
                            if (tile.Width == tileSize && tile.Height == tileSize)
                            {
                                using (var tileRoi = new Mat(canvas, new Rect(px, py, tileSize, tileSize)))
                                {
                                    tile.CopyTo(tileRoi);
                                }
                                loadedTiles++;
                            }
                        }
                        catch { /* skip corrupt tile */ }
                    }
                    if (loadedTiles == 0) throw new Exception("瓦片目录中未找到有效的 x_y.png 瓦片: " + tilesDir);
                }
                else
                {
                    throw new Exception("build_pyramid 需要 sourcePath 或 tilesDir");
                }

                var outputs = new List<Dictionary<string, object>>();
                foreach (int factor in factors.Distinct())
                {
                    int nw = Math.Max(1, canvas.Width / factor);
                    int nh = Math.Max(1, canvas.Height / factor);
                    string outFile = Path.Combine(outputDir, $"{prefix}_d{factor}.png");
                    if (factor == 1)
                    {
                        Cv2.ImWrite(outFile, canvas);
                    }
                    else
                    {
                        using var resized = new Mat();
                        Cv2.Resize(canvas, resized, new Size(nw, nh), 0, 0, InterpolationFlags.Area);
                        Cv2.ImWrite(outFile, resized);
                    }
                    outputs.Add(new Dictionary<string, object>
                    {
                        { "factor", factor },
                        { "width", nw },
                        { "height", nh },
                        { "path", outFile },
                        { "filename", Path.GetFileName(outFile) },
                    });
                }

                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "sourceWidth", canvas.Width },
                    { "sourceHeight", canvas.Height },
                    { "outputs", outputs },
                    { "backend", "pro" },
                };
            }
            finally
            {
                canvas?.Dispose();
            }
        }

        private struct ZoneStats
        {
            public double Openness;
            public double FoliageRatio;
            public double DarkWallRatio;
            public double SkyBrightRatio;
            public double EdgeDensity;
        }

        private struct SceneColorProfile
        {
            public bool UseFoliageColor;
            public bool UseSkyHue;
            public int FoliageHMin, FoliageHMax, FoliageSMin, FoliageVMin, FoliageVMax;
            public int SkyHMin, SkyHMax, SkySMin, SkyMinV;
            public int BrightNeutralMaxS, BrightNeutralMinV;
            public int DarkWallMaxV;
        }

        private static SceneColorProfile ResolveSceneProfile(JsonElement p)
        {
            string profile = GetStr(p, "sceneProfile", "default").Trim().ToLowerInvariant();
            var cfg = new SceneColorProfile
            {
                // 'default': outdoor daylight; 'neutral': geometry/edge/gradient-only (any biome/sci-fi/indoor);
                // 'snow': bright snow/ice worlds; 'night': low-light/dark worlds
                UseFoliageColor = profile == "default" || profile == "outdoor" || profile == "custom",
                UseSkyHue = profile == "default" || profile == "outdoor" || profile == "custom",
                FoliageHMin = GetInt(p, "foliageHMin", 26),
                FoliageHMax = GetInt(p, "foliageHMax", 95),
                FoliageSMin = GetInt(p, "foliageSMin", 42),
                FoliageVMin = GetInt(p, "foliageVMin", 24),
                FoliageVMax = GetInt(p, "foliageVMax", 215),
                SkyHMin = GetInt(p, "skyHMin", 90),
                SkyHMax = GetInt(p, "skyHMax", 132),
                SkySMin = GetInt(p, "skySMin", 25),
                SkyMinV = GetInt(p, "skyMinV", profile == "night" ? 45 : 125),
                BrightNeutralMaxS = GetInt(p, "skyNeutralMaxS", profile == "snow" ? 55 : 72),
                BrightNeutralMinV = GetInt(p, "skyNeutralMinV", profile == "night" ? 70 : (profile == "snow" ? 210 : 168)),
                DarkWallMaxV = GetInt(p, "darkWallMaxV", profile == "night" ? 24 : 50),
            };
            return cfg;
        }

        private static ZoneStats EvalForwardZone(Mat hsv, Mat edges, int x0, int y0, int x1, int y1, bool excludeAvatar, SceneColorProfile profile)
        {
            int w = hsv.Width, h = hsv.Height;
            x0 = Math.Max(0, Math.Min(w - 1, x0));
            y0 = Math.Max(0, Math.Min(h - 1, y0));
            x1 = Math.Max(x0 + 1, Math.Min(w, x1));
            y1 = Math.Max(y0 + 1, Math.Min(h, y1));
            int avX0 = (int)(w * 0.34), avX1 = (int)(w * 0.66);
            int avY0 = (int)(h * 0.48), avY1 = h;

            int total = 0, foliage = 0, darkWall = 0, skyBright = 0, edgeCnt = 0;
            for (int y = y0; y < y1; y++)
            {
                for (int x = x0; x < x1; x++)
                {
                    if (excludeAvatar && x >= avX0 && x <= avX1 && y >= avY0 && y <= avY1) continue;
                    total++;
                    Vec3b px = hsv.At<Vec3b>(y, x);
                    byte H = px.Item0, S = px.Item1, V = px.Item2;
                    if (profile.UseFoliageColor && H >= profile.FoliageHMin && H <= profile.FoliageHMax
                        && S >= profile.FoliageSMin && V >= profile.FoliageVMin && V <= profile.FoliageVMax)
                    {
                        foliage++;
                    }
                    else if (V <= profile.DarkWallMaxV || (profile.UseFoliageColor && H >= 8 && H <= 25 && S >= 35 && V <= 95))
                    {
                        darkWall++;
                    }
                    bool isSkyPx = (S <= profile.BrightNeutralMaxS + 13 && V >= Math.Max(60, profile.BrightNeutralMinV - 13))
                        || (profile.UseSkyHue && H >= profile.SkyHMin && H <= profile.SkyHMax && S >= profile.SkySMin && V >= Math.Max(40, profile.SkyMinV - 10));
                    if (isSkyPx) skyBright++;
                    if (edges.At<byte>(y, x) > 0) edgeCnt++;
                }
            }
            if (total <= 0)
            {
                return new ZoneStats { Openness = 0.5 };
            }
            double folR = (double)foliage / total;
            double darkR = (double)darkWall / total;
            double skyR = (double)skyBright / total;
            double edgeR = (double)edgeCnt / total;
            double edgePenalty = Math.Min(1.0, edgeR * 3.2);
            double occPenalty = Math.Min(1.0, folR + darkR);
            double open = Math.Max(0.0, Math.Min(1.0, 0.42 * skyR + 0.38 * (1.0 - edgePenalty) + 0.20 * (1.0 - occPenalty)));
            return new ZoneStats
            {
                Openness = open,
                FoliageRatio = folR,
                DarkWallRatio = darkR,
                SkyBrightRatio = skyR,
                EdgeDensity = edgeR,
            };
        }

        private static object ForwardProbeReset(JsonElement p)
        {
            string slot = GetStr(p, "slot").Trim();
            if (slot.Length == 0)
            {
                foreach (var kv in PrevFlowGray) kv.Value?.Dispose();
                PrevFlowGray.Clear();
                PrevFlowOrder.Clear();
                return new Dictionary<string, object> { { "ok", true }, { "cleared", "all" } };
            }
            if (PrevFlowGray.TryGetValue(slot, out var old))
            {
                old?.Dispose();
                PrevFlowGray.Remove(slot);
            }
            return new Dictionary<string, object> { { "ok", true }, { "cleared", slot } };
        }

        private static object ForwardProbe(JsonElement p)
        {
            string slot = GetStr(p, "slot").Trim();
            if (slot.Length == 0) slot = "default";
            bool reset = GetBool(p, "reset", false);
            bool excludeAvatar = GetBool(p, "excludeAvatar", true);
            double stallThreshold = GetDouble(p, "stallThreshold", 0.42);
            double stallP85Threshold = GetDouble(p, "stallP85Threshold", 0.95);
            double movingPixThreshold = GetDouble(p, "movingPixThreshold", 0.45);
            string regionStr = GetStr(p, "region").Trim();

            var src = ResolveSource(p, out bool ownsSrc);
            try
            {
                int srcW = src.Bgr.Width;
                int srcH = src.Bgr.Height;
                Rect roi;
                if (regionStr.Length > 0)
                {
                    roi = ParseRegion(regionStr, srcW, srcH);
                }
                else
                {
                    // Default gameplay viewport excluding outer HUD margins
                    int rx = (int)(srcW * 0.12);
                    int ry = (int)(srcH * 0.08);
                    int rw = Math.Max(16, (int)(srcW * 0.76));
                    int rh = Math.Max(16, (int)(srcH * 0.80));
                    roi = new Rect(rx, ry, Math.Min(rw, srcW - rx), Math.Min(rh, srcH - ry));
                }

                const int smallW = 160;
                const int smallH = 90;
                using var roiMat = new Mat(src.Bgr, roi);
                using var bgrSmall = new Mat();
                Cv2.Resize(roiMat, bgrSmall, new Size(smallW, smallH), 0, 0, InterpolationFlags.Area);
                using var graySmall = new Mat();
                Cv2.CvtColor(bgrSmall, graySmall, ColorConversionCodes.BGR2GRAY);

                bool hasPrev = false;
                double flowMag = 0.0;
                double flowP85 = 0.0;
                double botFlowMag = 0.0;
                double botFlowP85 = 0.0;
                double movingRatio = 0.0;
                double flowYMean = 0.0;
                double topFlowY = 0.0;
                double botFlowY = 0.0;
                double sceneMotion5Col = 0.0;
                double sidesDiffMean = 0.0;
                bool stalledByFlow = false;

                if (reset && PrevFlowGray.TryGetValue(slot, out var resetMat))
                {
                    resetMat?.Dispose();
                    PrevFlowGray.Remove(slot);
                }

                if (PrevFlowGray.TryGetValue(slot, out var prevGray) && prevGray != null && !prevGray.Empty()
                    && prevGray.Width == smallW && prevGray.Height == smallH)
                {
                    hasPrev = true;
                    using var flow = new Mat();
                    // 3 pyramid levels double trackable fast-ground displacement (up to ~20px on 160x90)
                    // so fast low-altitude flight never saturates/aliases Farneback optical flow!
                    Cv2.CalcOpticalFlowFarneback(prevGray, graySmall, flow, 0.5, 3, 13, 3, 5, 1.1, 0);
                    int avX0 = (int)(smallW * 0.34), avX1 = (int)(smallW * 0.66);
                    int avY0 = (int)(smallH * 0.46), avY1 = smallH;
                    int botBandY0 = (int)(smallH * 0.54);
                    double sumMag = 0.0;
                    double sumBotMag = 0.0;
                    double sumFyTop = 0.0, sumFyBot = 0.0;
                    int cntTop = 0, cntBot = 0;
                    int movingCnt = 0;
                    var mags = new List<double>(2048);
                    var botMags = new List<double>(1024);
                    for (int y = 4; y < smallH - 4; y += 2)
                    {
                        for (int x = 4; x < smallW - 4; x += 2)
                        {
                            if (excludeAvatar && x >= avX0 && x <= avX1 && y >= avY0 && y <= avY1) continue;
                            Vec2f v = flow.At<Vec2f>(y, x);
                            double m = Math.Sqrt(v.Item0 * v.Item0 + v.Item1 * v.Item1);
                            sumMag += m;
                            mags.Add(m);
                            if (m >= movingPixThreshold) movingCnt++;
                            if (y < smallH / 2) { sumFyTop += v.Item1; cntTop++; }
                            else { sumFyBot += v.Item1; cntBot++; }
                            if (y >= botBandY0)
                            {
                                sumBotMag += m;
                                botMags.Add(m);
                            }
                        }
                    }
                    if (mags.Count > 0)
                    {
                        flowMag = sumMag / mags.Count;
                        movingRatio = (double)movingCnt / mags.Count;
                        mags.Sort();
                        int p85Idx = Math.Min(mags.Count - 1, (int)(mags.Count * 0.85));
                        flowP85 = mags[p85Idx];
                        if (cntTop > 0) topFlowY = sumFyTop / cntTop;
                        if (cntBot > 0) botFlowY = sumFyBot / cntBot;
                        flowYMean = (sumFyTop + sumFyBot) / mags.Count;
                    }
                    if (botMags.Count > 0)
                    {
                        botFlowMag = sumBotMag / botMags.Count;
                        botMags.Sort();
                        int bp85Idx = Math.Min(botMags.Count - 1, (int)(botMags.Count * 0.85));
                        botFlowP85 = botMags[bp85Idx];
                    }
                    // Calibrated from live 3D open-world flight:
                    // Idle/blocked (ambient motion): flowMag ~0.19-0.26, flowP85 ~0.49-0.65, movingRatio ~0.16-0.22.
                    // Moving/flying freely: flowMag ~2.5-4.0, flowP85 ~4.0-6.8, movingRatio ~0.85-0.99.
                    stalledByFlow = flowP85 < stallP85Threshold && flowMag < stallThreshold && movingRatio < 0.35;

                    // Multi-column upper background band median absdiff (immune to local/single-side foreground animation)
                    using var absDiff = new Mat();
                    Cv2.Absdiff(prevGray, graySmall, absDiff);
                    int ubY0 = (int)(smallH * 0.12), ubY1 = (int)(smallH * 0.36);
                    int ubX0 = (int)(smallW * 0.25), ubX1 = (int)(smallW * 0.85);
                    int colW = Math.Max(4, (ubX1 - ubX0) / 5);
                    var colMeans = new List<double>(5);
                    for (int ci = 0; ci < 5; ci++)
                    {
                        int cx0 = ubX0 + ci * colW;
                        int cw = Math.Min(colW, smallW - cx0);
                        if (cw <= 0 || ubY1 <= ubY0) continue;
                        using var sub = new Mat(absDiff, new Rect(cx0, ubY0, cw, ubY1 - ubY0));
                        colMeans.Add(Cv2.Mean(sub).Val0);
                    }
                    if (colMeans.Count > 0)
                    {
                        colMeans.Sort();
                        sceneMotion5Col = colMeans[colMeans.Count / 2];
                    }

                    // Peripheral left+right side bands diff (for deterministic camera pitch hard-stop detection)
                    int sdY0 = (int)(smallH * 0.15), sdY1 = (int)(smallH * 0.75);
                    int sdW = Math.Max(4, (int)(smallW * 0.22));
                    using var leftSide = new Mat(absDiff, new Rect((int)(smallW * 0.04), sdY0, sdW, sdY1 - sdY0));
                    using var rightSide = new Mat(absDiff, new Rect(Math.Max(0, smallW - (int)(smallW * 0.04) - sdW), sdY0, sdW, sdY1 - sdY0));
                    sidesDiffMean = 0.5 * (Cv2.Mean(leftSide).Val0 + Cv2.Mean(rightSide).Val0);
                }

                if (PrevFlowGray.TryGetValue(slot, out var oldSlot))
                {
                    oldSlot?.Dispose();
                }
                else
                {
                    PrevFlowOrder.Enqueue(slot);
                }
                PrevFlowGray[slot] = graySmall.Clone();
                while (PrevFlowOrder.Count > 8)
                {
                    string oldest = PrevFlowOrder.Dequeue();
                    if (oldest != slot && PrevFlowGray.TryGetValue(oldest, out var oldestMat))
                    {
                        oldestMat?.Dispose();
                        PrevFlowGray.Remove(oldest);
                    }
                }

                using var hsvSmall = new Mat();
                Cv2.CvtColor(bgrSmall, hsvSmall, ColorConversionCodes.BGR2HSV);
                using var blurSmall = new Mat();
                Cv2.GaussianBlur(graySmall, blurSmall, new Size(3, 3), 0);
                using var edgesSmall = new Mat();
                Cv2.Canny(blurSmall, edgesSmall, 55, 140);
                using var gxSmall = new Mat();
                using var gySmall = new Mat();
                using var gradMag = new Mat();
                Cv2.Sobel(blurSmall, gxSmall, MatType.CV_32F, 1, 0, 3);
                Cv2.Sobel(blurSmall, gySmall, MatType.CV_32F, 0, 1, 3);
                Cv2.Magnitude(gxSmall, gySmall, gradMag);

                var sceneProfile = ResolveSceneProfile(p);
                var zLeft = EvalForwardZone(hsvSmall, edgesSmall, 6, 12, 54, 52, false, sceneProfile);
                // Restrict center occlusion probe to the upper-mid flight horizon (y=12..44) so ground/terrain
                // below the horizon never trigger false occlusion during open-air traversal!
                var zCenter = EvalForwardZone(hsvSmall, edgesSmall, 54, 12, 106, 44, excludeAvatar, sceneProfile);
                var zRight = EvalForwardZone(hsvSmall, edgesSmall, 106, 12, 154, 52, false, sceneProfile);
                var zTop = EvalForwardZone(hsvSmall, edgesSmall, 28, 4, 132, 26, false, sceneProfile);
                var zTopBand = EvalForwardZone(hsvSmall, edgesSmall, 16, 2, 144, 24, false, sceneProfile);
                var zUpperHalf = EvalForwardZone(hsvSmall, edgesSmall, 12, 2, 148, 45, false, sceneProfile);
                var zBotBand = EvalForwardZone(hsvSmall, edgesSmall, 16, 52, 144, 86, excludeAvatar, sceneProfile);

                // Textureless smooth-sky profile (Sobel gradient < 18 + configurable sceneProfile priors):
                // Separates open textureless sky/ceiling from high-gradient textured rocks, walls, or ground!
                double[] rowSky = new double[smallH];
                int hAvX0 = (int)(smallW * 0.34), hAvX1 = (int)(smallW * 0.66), hAvY0 = (int)(smallH * 0.42);
                int topSmoothTot = 0, topSmoothSky = 0;
                int upSmoothTot = 0, upSmoothSky = 0;
                int botSmoothTot = 0, botSmoothSky = 0;
                double topGradSum = 0.0, botGradSum = 0.0;
                int topGradCnt = 0, botGradCnt = 0;
                for (int y = 0; y < smallH; y++)
                {
                    int tot = 0, sky = 0;
                    for (int x = 12; x < smallW - 12; x += 2)
                    {
                        if (excludeAvatar && y >= hAvY0 && x >= hAvX0 && x <= hAvX1) continue;
                        tot++;
                        float g = gradMag.At<float>(y, x);
                        Vec3b px = hsvSmall.At<Vec3b>(y, x);
                        byte H = px.Item0, S = px.Item1, V = px.Item2;
                        bool isSmoothSky = g < 18.0f && (
                            (S <= sceneProfile.BrightNeutralMaxS && V >= sceneProfile.BrightNeutralMinV)
                            || (sceneProfile.UseSkyHue && H >= sceneProfile.SkyHMin && H <= sceneProfile.SkyHMax && S >= sceneProfile.SkySMin && V >= sceneProfile.SkyMinV)
                        );
                        if (isSmoothSky) sky++;
                        if (y >= 2 && y < 24) { topSmoothTot++; if (isSmoothSky) topSmoothSky++; topGradSum += g; topGradCnt++; }
                        if (y >= 2 && y < 45) { upSmoothTot++; if (isSmoothSky) upSmoothSky++; }
                        if (y >= 52 && y < 86) { botSmoothTot++; if (isSmoothSky) botSmoothSky++; botGradSum += g; botGradCnt++; }
                    }
                    rowSky[y] = tot > 0 ? (double)sky / tot : 0.0;
                }
                double topGradMean = topGradCnt > 0 ? topGradSum / topGradCnt : 0.0;
                double botGradMean = botGradCnt > 0 ? botGradSum / botGradCnt : 0.0;
                double topSmoothSkyRatio = topSmoothTot > 0 ? (double)topSmoothSky / topSmoothTot : 0.0;
                double upperSmoothSkyRatio = upSmoothTot > 0 ? (double)upSmoothSky / upSmoothTot : 0.0;
                double bottomSmoothSkyRatio = botSmoothTot > 0 ? (double)botSmoothSky / botSmoothTot : 0.0;

                int skyDepthRow = 0;
                double cumSky = 0.0;
                int cumRows = 0;
                for (int y = 2; y < smallH - 4; y++)
                {
                    double s3 = (rowSky[y - 1] + rowSky[y] + rowSky[y + 1]) / 3.0;
                    cumSky += s3;
                    cumRows++;
                    if (s3 >= 0.30 && (cumSky / cumRows) >= 0.34)
                    {
                        skyDepthRow = y;
                    }
                    else if (y > 8 && s3 < 0.18 && skyDepthRow > 0)
                    {
                        break;
                    }
                }
                double horizonY = skyDepthRow / (double)smallH;
                double topSkyRatio = topSmoothSkyRatio;
                double upperSkyRatio = upperSmoothSkyRatio;
                double topGroundRatio = Math.Min(1.0, zTopBand.FoliageRatio + zTopBand.DarkWallRatio);
                double bottomSkyRatio = bottomSmoothSkyRatio;
                double botGroundRatio = Math.Min(1.0, zBotBand.FoliageRatio + zBotBand.DarkWallRatio);

                bool centerOccluded = (zCenter.FoliageRatio >= 0.62 && zCenter.EdgeDensity >= 0.16 && zCenter.SkyBrightRatio < 0.05)
                    || zCenter.DarkWallRatio >= 0.58
                    || ((zCenter.FoliageRatio + zCenter.DarkWallRatio) >= 0.78 && zCenter.SkyBrightRatio < 0.03);

                // Symmetric, texture-verified continuous horizon pitch error in [-1..+1]:
                //   +1 (pitchError > 0): staring DOWN at textured ground -> need mouse UP (dy < 0)
                //   -1 (pitchError < 0): staring UP into open smooth sky -> need mouse DOWN (dy > 0)
                //    0 (deadband): level flight (including high-altitude hazy vistas & rocky/forest terrain) -> ZERO mouse move!
                int horizonPitchHint = 0;
                double pitchError = 0.0;
                bool clearlyStaringSky = (horizonY >= 0.64 && topSkyRatio >= 0.78 && upperSkyRatio >= 0.72 && bottomSkyRatio >= 0.36 && botGradMean < 15.0)
                    || (topSkyRatio >= 0.85 && upperSkyRatio >= 0.80 && bottomSkyRatio >= 0.42 && botGroundRatio < 0.18 && botGradMean < 14.0);
                bool clearlyStaringGround = !centerOccluded && topSkyRatio < 0.06 && horizonY < 0.10 && (
                    topGroundRatio >= 0.50
                    || topGradMean >= 18.5
                    || (hasPrev && topFlowY > 0.35 && (topGroundRatio >= 0.30 || topGradMean >= 13.0))
                );
                if (clearlyStaringSky)
                {
                    horizonPitchHint = -1;
                    double excess = Math.Max(horizonY - 0.50, (bottomSkyRatio - 0.25) * 1.1);
                    pitchError = -Math.Max(0.30, Math.Min(1.0, excess / 0.35));
                }
                else if (clearlyStaringGround)
                {
                    horizonPitchHint = 1;
                    pitchError = Math.Max(0.30, Math.Min(1.0, (0.20 - horizonY) / 0.20));
                }
                bool climbHint = centerOccluded || (zTop.Openness > zCenter.Openness + 0.16 && zCenter.Openness < 0.36);
                double lrDiff = zRight.Openness - zLeft.Openness;
                double steerHintDeg = 0.0;
                if ((centerOccluded || zCenter.Openness < 0.38) && Math.Abs(lrDiff) >= 0.08)
                {
                    steerHintDeg = Math.Max(-18.0, Math.Min(18.0, lrDiff * 45.0));
                }

                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "slot", slot },
                    { "hasPrev", hasPrev },
                    { "flowMag", Math.Round(flowMag, 4) },
                    { "flowP85", Math.Round(flowP85, 4) },
                    { "botFlowMag", Math.Round(botFlowMag, 4) },
                    { "botFlowP85", Math.Round(botFlowP85, 4) },
                    { "topGradMean", Math.Round(topGradMean, 2) },
                    { "botGradMean", Math.Round(botGradMean, 2) },
                    { "flowYMean", Math.Round(flowYMean, 4) },
                    { "topFlowY", Math.Round(topFlowY, 4) },
                    { "botFlowY", Math.Round(botFlowY, 4) },
                    { "movingRatio", Math.Round(movingRatio, 4) },
                    { "sceneMotion5Col", Math.Round(sceneMotion5Col, 3) },
                    { "sidesDiffMean", Math.Round(sidesDiffMean, 3) },
                    { "stalledByFlow", stalledByFlow },
                    { "centerOccluded", centerOccluded },
                    { "foliageRatio", Math.Round(zCenter.FoliageRatio, 4) },
                    { "darkWallRatio", Math.Round(zCenter.DarkWallRatio, 4) },
                    { "edgeDensity", Math.Round(zCenter.EdgeDensity, 4) },
                    { "horizonY", Math.Round(horizonY, 4) },
                    { "topSkyRatio", Math.Round(topSkyRatio, 4) },
                    { "upperSkyRatio", Math.Round(upperSkyRatio, 4) },
                    { "topGroundRatio", Math.Round(topGroundRatio, 4) },
                    { "bottomSkyRatio", Math.Round(bottomSkyRatio, 4) },
                    { "horizonPitchHint", horizonPitchHint },
                    { "pitchError", Math.Round(pitchError, 4) },
                    { "openness", new Dictionary<string, object>
                        {
                            { "left", Math.Round(zLeft.Openness, 4) },
                            { "center", Math.Round(zCenter.Openness, 4) },
                            { "right", Math.Round(zRight.Openness, 4) },
                            { "top", Math.Round(zTop.Openness, 4) },
                        }
                    },
                    { "steerHintDeg", Math.Round(steerHintDeg, 2) },
                    { "climbHint", climbHint },
                    { "backend", "pro" },
                };
            }
            finally
            {
                if (ownsSrc) src.Dispose();
            }
        }

        private static double MedianOf(List<double> vals)
        {
            if (vals == null || vals.Count == 0) return 0.0;
            var sorted = new List<double>(vals);
            sorted.Sort();
            int n = sorted.Count;
            return (n % 2 == 1) ? sorted[n / 2] : 0.5 * (sorted[n / 2 - 1] + sorted[n / 2]);
        }

        private static double PercentileOf(List<double> vals, double pct)
        {
            if (vals == null || vals.Count == 0) return 0.0;
            var sorted = new List<double>(vals);
            sorted.Sort();
            if (sorted.Count == 1) return sorted[0];
            double pos = Math.Max(0.0, Math.Min(1.0, pct)) * (sorted.Count - 1);
            int lo = (int)Math.Floor(pos);
            int hi = Math.Min(sorted.Count - 1, lo + 1);
            double frac = pos - lo;
            return sorted[lo] * (1.0 - frac) + sorted[hi] * frac;
        }

        private static Mat ResolveOptionalPrevGray(JsonElement p, int targetW, int targetH, double scale)
        {
            string prevPath = GetStr(p, "prevPath").Trim();
            string prevImage = GetStr(p, "prevImage");
            if (prevPath.Length == 0 && prevImage.Length == 0) return null;
            using var raw = prevPath.Length > 0 ? LoadFileMat(prevPath, ImreadModes.Grayscale) : DecodeMat(prevImage, ImreadModes.Grayscale);
            var resized = new Mat();
            if (targetW > 0 && targetH > 0)
            {
                Cv2.Resize(raw, resized, new Size(targetW, targetH), 0, 0, InterpolationFlags.Area);
            }
            else if (scale > 0 && Math.Abs(scale - 1.0) > 1e-3)
            {
                Cv2.Resize(raw, resized, new Size(), scale, scale, InterpolationFlags.Area);
            }
            else
            {
                raw.CopyTo(resized);
            }
            return resized;
        }

        private static void StoreLruMat(Dictionary<string, Mat> cache, Queue<string> order, string slot, Mat mat, int maxSize = 8)
        {
            if (cache.TryGetValue(slot, out var old)) old?.Dispose();
            else order.Enqueue(slot);
            cache[slot] = mat;
            while (order.Count > maxSize)
            {
                string oldest = order.Dequeue();
                if (oldest != slot && cache.TryGetValue(oldest, out var oldestMat))
                {
                    oldestMat?.Dispose();
                    cache.Remove(oldest);
                }
            }
        }

        /// <summary>
        /// Monocular sparse Lucas-Kanade projective ground-height and visual-horizon estimator.
        /// Game-agnostic pure pinhole geometry: intersects outward ground-strip optical flow rays with
        /// the vertical centerline to recover visual horizon cy, then computes metric height from known
        /// horizontal travel distance and camera hfov.
        /// </summary>
        private static object EstimateGroundHeight(JsonElement p)
        {
            string slot = GetStr(p, "slot").Trim();
            if (slot.Length == 0) slot = "default";
            bool reset = GetBool(p, "reset", false);
            double distance = GetDouble(p, "distance", 0.0);
            double hfov = Math.Max(20.0, Math.Min(150.0, GetDouble(p, "hfov", 90.0)));
            double cropFraction = Math.Max(0.2, Math.Min(1.0, GetDouble(p, "cropFraction", 1.0)));
            int normWidth = Math.Max(160, Math.Min(1280, GetInt(p, "width", 640)));
            double bandY0 = Math.Max(0.2, Math.Min(0.95, GetDouble(p, "bandY0", 0.62)));
            double bandY1 = Math.Max(bandY0 + 0.05, Math.Min(1.0, GetDouble(p, "bandY1", 0.88)));
            double leftX0 = Math.Max(0.0, Math.Min(0.45, GetDouble(p, "leftX0", 0.12)));
            double leftX1 = Math.Max(leftX0 + 0.05, Math.Min(0.48, GetDouble(p, "leftX1", 0.42)));
            double rightX0 = Math.Max(0.52, Math.Min(0.95, GetDouble(p, "rightX0", 0.58)));
            double rightX1 = Math.Max(rightX0 + 0.05, Math.Min(1.0, GetDouble(p, "rightX1", 0.88)));

            if (reset && PrevHeightGray.TryGetValue(slot, out var rOld))
            {
                rOld?.Dispose();
                PrevHeightGray.Remove(slot);
            }

            var src = ResolveSource(p, out bool ownsSrc);
            Mat explicitPrev = null;
            try
            {
                int srcW = src.Bgr.Width;
                int srcH = src.Bgr.Height;
                int w = Math.Min(normWidth, srcW);
                int h = Math.Max(90, (int)Math.Round((double)w * srcH / Math.Max(1, srcW)));
                using var resizedBgr = new Mat();
                Cv2.Resize(src.Bgr, resizedBgr, new Size(w, h), 0, 0, InterpolationFlags.Area);
                using var currGray = new Mat();
                Cv2.CvtColor(resizedBgr, currGray, ColorConversionCodes.BGR2GRAY);

                explicitPrev = ResolveOptionalPrevGray(p, w, h, 1.0);
                Mat prevGray = explicitPrev;
                if (prevGray == null)
                {
                    PrevHeightGray.TryGetValue(slot, out prevGray);
                }

                if (prevGray == null || prevGray.Empty() || prevGray.Width != w || prevGray.Height != h)
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", false }, { "valid", false }, { "reason", "no_previous_frame" }, { "backend", "pro" },
                    };
                }

                if (double.IsNaN(distance) || double.IsInfinity(distance) || distance <= 0.0)
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "invalid_distance" }, { "backend", "pro" },
                    };
                }

                // Build symmetric left/right lower ground-strip mask
                using var mask = new Mat(h, w, MatType.CV_8UC1, Scalar.All(0));
                int y0 = (int)(bandY0 * h), y1 = (int)(bandY1 * h);
                int lx0 = (int)(leftX0 * w), lx1 = (int)(leftX1 * w);
                int rx0 = (int)(rightX0 * w), rx1 = (int)(rightX1 * w);
                if (y1 > y0 && lx1 > lx0) mask[new Rect(lx0, y0, lx1 - lx0, y1 - y0)].SetTo(Scalar.All(255));
                if (y1 > y0 && rx1 > rx0) mask[new Rect(rx0, y0, rx1 - rx0, y1 - y0)].SetTo(Scalar.All(255));

                Point2f[] pts = Cv2.GoodFeaturesToTrack(prevGray, 160, 0.015, 3.0, mask, 3, false, 0.04);
                if (pts == null || pts.Length < 8)
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "insufficient_features" },
                        { "features", pts?.Length ?? 0 }, { "backend", "pro" },
                    };
                }

                Point2f[] nxt = new Point2f[pts.Length];
                byte[] fwdStatus;
                float[] fwdErr;
                Cv2.CalcOpticalFlowPyrLK(prevGray, currGray, pts, ref nxt, out fwdStatus, out fwdErr,
                    new Size(11, 11), 2, new TermCriteria(CriteriaTypes.Eps | CriteriaTypes.Count, 20, 0.03));

                Point2f[] back = new Point2f[pts.Length];
                byte[] bwdStatus;
                float[] bwdErr;
                Cv2.CalcOpticalFlowPyrLK(currGray, prevGray, nxt, ref back, out bwdStatus, out bwdErr,
                    new Size(11, 11), 2, new TermCriteria(CriteriaTypes.Eps | CriteriaTypes.Count, 20, 0.03));

                double cx = (w - 1) * 0.5;
                var movingIdx = new List<int>(pts.Length);
                var horizonRows = new List<double>(pts.Length);

                for (int i = 0; i < pts.Length; i++)
                {
                    if (fwdStatus[i] == 0 || bwdStatus[i] == 0) continue;
                    double fbErr = Math.Sqrt(Math.Pow(back[i].X - pts[i].X, 2) + Math.Pow(back[i].Y - pts[i].Y, 2));
                    if (fbErr >= 0.65) continue;
                    double dx = nxt[i].X - pts[i].X;
                    double dy = nxt[i].Y - pts[i].Y;
                    if (Math.Abs(dx) <= 0.35) continue;
                    if ((pts[i].X - cx) * dx <= 0.0) continue;
                    movingIdx.Add(i);
                    double row = pts[i].Y - (pts[i].X - cx) * dy / dx;
                    horizonRows.Add(row);
                }

                if (movingIdx.Count < 8)
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "insufficient_motion" },
                        { "movingCount", movingIdx.Count }, { "backend", "pro" },
                    };
                }

                double cy = MedianOf(horizonRows);
                if (!(cy > -0.15 * h && cy < 0.65 * h))
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "horizon_out_of_range" },
                        { "horizonNorm", Math.Round(cy / h, 4) }, { "backend", "pro" },
                    };
                }

                double f = w / (2.0 * cropFraction * Math.Tan(hfov * Math.PI / 360.0));
                double pitchRatio = ((h - 1) * 0.5 - cy) / f;
                double cosPitchSq = 1.0 / (1.0 + pitchRatio * pitchRatio);

                var goodHeights = new List<double>(movingIdx.Count);
                var goodSides = new List<bool>(movingIdx.Count); // true = left, false = right

                foreach (int i in movingIdx)
                {
                    double rx = pts[i].X - cx;
                    double ry = pts[i].Y - cy;
                    double rNorm = Math.Sqrt(rx * rx + ry * ry);
                    if (rNorm < 1e-3) continue;
                    double ux = rx / rNorm;
                    double uy = ry / rNorm;
                    double dx = nxt[i].X - pts[i].X;
                    double dy = nxt[i].Y - pts[i].Y;
                    double outward = dx * ux + dy * uy;
                    double cross = Math.Abs(dy * ux - dx * uy);
                    if (outward <= 0.45 || cross >= 0.45 + 0.15 * outward) continue;
                    if (nxt[i].X < 0 || nxt[i].X >= w || nxt[i].Y >= h) continue;
                    double estH = distance * cosPitchSq * (ry / f) * (1.0 + rNorm / Math.Max(outward, 0.01));
                    if (double.IsNaN(estH) || double.IsInfinity(estH) || estH <= 0.0) continue;
                    goodHeights.Add(estH);
                    goodSides.Add(rx < 0);
                }

                if (goodHeights.Count < 8)
                {
                    if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "insufficient_radial_inliers" },
                        { "goodCount", goodHeights.Count }, { "horizonNorm", Math.Round(cy / h, 4) }, { "backend", "pro" },
                    };
                }

                double medH = MedianOf(goodHeights);
                var inlierHeights = new List<double>(goodHeights.Count);
                int leftInliers = 0, rightInliers = 0;
                for (int k = 0; k < goodHeights.Count; k++)
                {
                    if (Math.Abs(goodHeights[k] - medH) < 0.25 * medH)
                    {
                        inlierHeights.Add(goodHeights[k]);
                        if (goodSides[k]) leftInliers++;
                        else rightInliers++;
                    }
                }

                double confidence = (double)inlierHeights.Count / Math.Max(1, movingIdx.Count);
                if (explicitPrev == null) StoreLruMat(PrevHeightGray, PrevHeightOrder, slot, currGray.Clone());

                if (leftInliers < 3 || rightInliers < 3 || inlierHeights.Count < 8 || confidence < 0.45)
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", true }, { "hasPrev", true }, { "valid", false }, { "reason", "low_consensus" },
                        { "confidence", Math.Round(confidence, 4) },
                        { "inliers", inlierHeights.Count }, { "leftInliers", leftInliers }, { "rightInliers", rightInliers },
                        { "horizonNorm", Math.Round(cy / h, 4) }, { "backend", "pro" },
                    };
                }

                double finalHeight = MedianOf(inlierHeights);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "hasPrev", true },
                    { "valid", true },
                    { "height", Math.Round(finalHeight, 3) },
                    { "confidence", Math.Round(confidence, 4) },
                    { "horizonNorm", Math.Round(cy / h, 4) },
                    { "inliers", inlierHeights.Count },
                    { "leftInliers", leftInliers },
                    { "rightInliers", rightInliers },
                    { "backend", "pro" },
                };
            }
            finally
            {
                explicitPrev?.Dispose();
                if (ownsSrc) src.Dispose();
            }
        }

        /// <summary>
        /// Multi-patch Hanning-windowed phase-correlation vertical motion probe.
        /// Detects ground contact (vertical descent stall) or ceiling contact (ascent verification)
        /// across configurable peripheral regions, immune to foreground center avatar motion.
        /// </summary>
        private static object VerticalMotionProbe(JsonElement p)
        {
            string slot = GetStr(p, "slot").Trim();
            if (slot.Length == 0) slot = "default";
            bool reset = GetBool(p, "reset", false);
            double scale = Math.Max(0.2, Math.Min(1.0, GetDouble(p, "scale", 0.5)));
            int gridRows = Math.Max(1, Math.Min(6, GetInt(p, "gridRows", 3)));
            int gridCols = Math.Max(1, Math.Min(6, GetInt(p, "gridCols", 2)));
            double minResponse = Math.Max(0.02, Math.Min(0.8, GetDouble(p, "minResponse", 0.10)));
            double stillPx = Math.Max(0.2, Math.Min(10.0, GetDouble(p, "stillPx", 1.2)));

            if (reset && PrevVertGray.TryGetValue(slot, out var rOld))
            {
                rOld?.Dispose();
                PrevVertGray.Remove(slot);
            }

            // Parse optional normalized regions [[x0,y0,x1,y1], ...]
            var regions = new List<double[]>();
            if (p.ValueKind == JsonValueKind.Object && p.TryGetProperty("regions", out var regEl) && regEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in regEl.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.Array && item.GetArrayLength() >= 4)
                    {
                        var arr = new double[4];
                        int idx = 0;
                        foreach (var num in item.EnumerateArray())
                        {
                            if (idx < 4 && num.ValueKind == JsonValueKind.Number) arr[idx] = num.GetDouble();
                            idx++;
                        }
                        if (arr[2] > arr[0] && arr[3] > arr[1]) regions.Add(arr);
                    }
                }
            }
            if (regions.Count == 0)
            {
                regions.Add(new[] { 0.02, 0.40, 0.26, 0.84 });
                regions.Add(new[] { 0.64, 0.14, 0.86, 0.50 });
            }

            var src = ResolveSource(p, out bool ownsSrc);
            Mat explicitPrev = null;
            try
            {
                using var grayFull = new Mat();
                Cv2.CvtColor(src.Bgr, grayFull, ColorConversionCodes.BGR2GRAY);
                using var currSmall = new Mat();
                if (Math.Abs(scale - 1.0) > 1e-3)
                    Cv2.Resize(grayFull, currSmall, new Size(), scale, scale, InterpolationFlags.Area);
                else
                    grayFull.CopyTo(currSmall);

                using var currF = new Mat();
                currSmall.ConvertTo(currF, MatType.CV_32F);

                explicitPrev = ResolveOptionalPrevGray(p, currSmall.Width, currSmall.Height, scale);
                Mat prevF = null;
                bool ownsPrevF = false;
                if (explicitPrev != null)
                {
                    prevF = new Mat();
                    explicitPrev.ConvertTo(prevF, MatType.CV_32F);
                    ownsPrevF = true;
                }
                else
                {
                    PrevVertGray.TryGetValue(slot, out prevF);
                }

                try
                {
                    if (prevF == null || prevF.Empty() || prevF.Width != currF.Width || prevF.Height != currF.Height)
                    {
                        if (explicitPrev == null) StoreLruMat(PrevVertGray, PrevVertOrder, slot, currF.Clone());
                        return new Dictionary<string, object>
                        {
                            { "ok", true }, { "hasPrev", false }, { "valid", false }, { "validPatches", 0 }, { "backend", "pro" },
                        };
                    }

                    int h = currF.Height;
                    int w = currF.Width;
                    var absDys = new List<double>();
                    var signedDys = new List<double>();
                    var absDxs = new List<double>();

                    foreach (var reg in regions)
                    {
                        int x0 = Math.Max(0, Math.Min(w - 2, (int)(reg[0] * w)));
                        int y0 = Math.Max(0, Math.Min(h - 2, (int)(reg[1] * h)));
                        int x1 = Math.Max(x0 + 2, Math.Min(w, (int)(reg[2] * w)));
                        int y1 = Math.Max(y0 + 2, Math.Min(h, (int)(reg[3] * h)));

                        for (int r = 0; r < gridRows; r++)
                        {
                            for (int c = 0; c < gridCols; c++)
                            {
                                int ya = y0 + (y1 - y0) * r / gridRows;
                                int yb = y0 + (y1 - y0) * (r + 1) / gridRows;
                                int xa = x0 + (x1 - x0) * c / gridCols;
                                int xb = x0 + (x1 - x0) * (c + 1) / gridCols;
                                int pw = xb - xa, ph = yb - ya;
                                if (pw < 8 || ph < 8) continue;

                                using var pa = new Mat(prevF, new Rect(xa, ya, pw, ph));
                                using var pb = new Mat(currF, new Rect(xa, ya, pw, ph));
                                Cv2.MeanStdDev(pa, out _, out Scalar stdA);
                                if (stdA.Val0 < 3.0) continue;

                                using var hanning = new Mat();
                                Cv2.CreateHanningWindow(hanning, new Size(pw, ph), MatType.CV_32F);
                                Point2d shift = Cv2.PhaseCorrelate(pa, pb, hanning, out double response);
                                if (response >= minResponse)
                                {
                                    absDys.Add(Math.Abs(shift.Y) / scale);
                                    signedDys.Add(shift.Y / scale);
                                    absDxs.Add(Math.Abs(shift.X) / scale);
                                }
                            }
                        }
                    }

                    if (explicitPrev == null) StoreLruMat(PrevVertGray, PrevVertOrder, slot, currF.Clone());

                    if (absDys.Count < 3)
                    {
                        return new Dictionary<string, object>
                        {
                            { "ok", true }, { "hasPrev", true }, { "valid", false },
                            { "validPatches", absDys.Count }, { "backend", "pro" },
                        };
                    }

                    double dyP75 = PercentileOf(absDys, 0.75);
                    double signedDyMed = MedianOf(signedDys);
                    double dxMed = MedianOf(absDxs);
                    bool isStill = dyP75 < stillPx;
                    // When camera ascends, background shifts downward (+dy); when descending, background shifts upward (-dy)
                    string direction = isStill ? "still" : (signedDyMed > 0 ? "ascending" : "descending");

                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "hasPrev", true },
                        { "valid", true },
                        { "dyP75", Math.Round(dyP75, 3) },
                        { "signedDyMedian", Math.Round(signedDyMed, 3) },
                        { "dxMedian", Math.Round(dxMed, 3) },
                        { "validPatches", absDys.Count },
                        { "isStill", isStill },
                        { "direction", direction },
                        { "backend", "pro" },
                    };
                }
                finally
                {
                    if (ownsPrevF) prevF?.Dispose();
                }
            }
            finally
            {
                explicitPrev?.Dispose();
                if (ownsSrc) src.Dispose();
            }
        }
    }
}
