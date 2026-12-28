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
    /* ───────────────────────── Capture ───────────────────────── */

    private static Bitmap CapturePrintWindow(IntPtr hwnd, bool clientOnly = true)
    {
        var info = WindowInfoOf(hwnd);
        if (info == null) return null;
        int w = Convert.ToInt32(info["width"]);
        int h = Convert.ToInt32(info["height"]);
        if (w <= 0 || h <= 0 || w > 20000 || h > 20000) return null;
        Bitmap full = null;
        try
        {
            full = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(full))
            {
                IntPtr hdc = g.GetHdc();
                bool ok = PrintWindow(hwnd, hdc, 2);
                g.ReleaseHdc(hdc);
                if (!ok) return null;
            }
            if (!clientOnly)
            {
                var result = full;
                full = null;
                return result;
            }
            int ox = Convert.ToInt32(info["client_x"]) - Convert.ToInt32(info["x"]);
            int oy = Convert.ToInt32(info["client_y"]) - Convert.ToInt32(info["y"]);
            int cw = Convert.ToInt32(info["client_width"]);
            int ch = Convert.ToInt32(info["client_height"]);
            var rect = new Rectangle(ox, oy, cw, ch);
            rect.Intersect(new Rectangle(0, 0, full.Width, full.Height));
            if (rect.Width <= 0 || rect.Height <= 0) return null;
            return full.Clone(rect, PixelFormat.Format32bppArgb);
        }
        catch { return null; }
        finally { if (full != null) full.Dispose(); }
    }

    private static Bitmap CaptureScreen(int x, int y, int w, int h)
    {
        if (w <= 0 || h <= 0) return null;
        try
        {
            var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            return bmp;
        }
        catch { return null; }
    }

    private static bool IsBlank(Bitmap bmp)
    {
        if (bmp == null || bmp.Width <= 0 || bmp.Height <= 0) return true;
        BitmapData bd = null;
        try
        {
            var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
            bd = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            long sum = 0, sum2 = 0;
            int n = 0;
            int stepX = Math.Max(1, bmp.Width / 16);
            int stepY = Math.Max(1, bmp.Height / 12);
            long basePtr = bd.Scan0.ToInt64();
            for (int y = stepY / 2; y < bmp.Height; y += stepY)
            {
                long rowPtr = basePtr + (long)y * bd.Stride;
                for (int x = stepX / 2; x < bmp.Width; x += stepX)
                {
                    int px = Marshal.ReadInt32(new IntPtr(rowPtr + x * 4));
                    int b = px & 0xFF;
                    int g = (px >> 8) & 0xFF;
                    int r = (px >> 16) & 0xFF;
                    int lum = (b * 114 + g * 587 + r * 299) / 1000;
                    sum += lum; sum2 += (long)lum * lum; n++;
                }
            }
            if (n == 0) return true;
            double mean = (double)sum / n;
            double var = (double)sum2 / n - mean * mean;
            return var < 1.44 && mean < 6.0;
        }
        catch { return true; }
        finally { if (bd != null) bmp.UnlockBits(bd); }
    }

    private static Bitmap CaptureBitBlt(IntPtr hwnd, int w, int h, bool clientOnly)
    {
        if (w <= 0 || h <= 0) return null;
        IntPtr srcDc = clientOnly ? GetDC(hwnd) : GetWindowDC(hwnd);
        if (srcDc == IntPtr.Zero) return null;
        var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        try
        {
            using (var g = Graphics.FromImage(bmp))
            {
                IntPtr dstDc = g.GetHdc();
                try
                {
                    bool ok = BitBlt(dstDc, 0, 0, w, h, srcDc, 0, 0, 0x00CC0020); // SRCCOPY
                    if (!ok) { bmp.Dispose(); return null; }
                }
                finally { g.ReleaseHdc(dstDc); }
            }
            return bmp;
        }
        catch
        {
            bmp.Dispose();
            return null;
        }
        finally
        {
            ReleaseDC(hwnd, srcDc);
        }
    }

    private static Bitmap CaptureClientBitmap(IntPtr hwnd, string mode)
    {
        var info = WindowInfoOf(hwnd);
        if (info == null) return null;
        int cw = Convert.ToInt32(info["client_width"]);
        int ch = Convert.ToInt32(info["client_height"]);
        if (cw <= 0 || ch <= 0) return null;
        Bitmap img = null;
        if (mode == "background")
        {
            var pw = CapturePrintWindow(hwnd);
            if (pw != null && !IsBlank(pw)) img = pw;
            else
            {
                if (pw != null) pw.Dispose();
                img = CaptureBitBlt(hwnd, cw, ch, true);
            }
            return img;
        }
        if (mode == "dxgi")
        {
            img = CaptureDxgiBitmap(Convert.ToInt32(info["client_x"]), Convert.ToInt32(info["client_y"]), cw, ch);
            return img;
        }
        if (mode == "wgc")
        {
            img = CaptureWgcBitmap(hwnd, true);
            if (img == null) img = CapturePrintWindow(hwnd, true);
            return img;
        }
        if (mode == "wgc")
        {
            img = CaptureWgcBitmap(hwnd, false);
            if (img == null) img = CapturePrintWindow(hwnd, false);
            return img;
        }
        if (mode == "fast_screen" || mode == "fast")
        {
            int sx = Convert.ToInt32(info["client_x"]);
            int sy = Convert.ToInt32(info["client_y"]);
            img = CaptureDxgiBitmap(sx, sy, cw, ch);
            if (img == null) img = CaptureFastScreenBitmap(sx, sy, cw, ch);
            return img;
        }
        if (mode == "bitblt")
        {
            img = CaptureBitBlt(hwnd, cw, ch, true);
        }
        if (img == null && (mode == "auto" || mode == "printwindow"))
        {
            var full = CapturePrintWindow(hwnd);
            if (full != null && !IsBlank(full))
            {
                img = full;
            }
            else if (full != null) full.Dispose();
        }
        if (img == null && (mode == "auto" || mode == "screen"))
            img = CaptureScreen(Convert.ToInt32(info["client_x"]), Convert.ToInt32(info["client_y"]), cw, ch);
        return img;
    }

    private static Bitmap CaptureFullBitmap(IntPtr hwnd, string mode)
    {
        var info = WindowInfoOf(hwnd);
        if (info == null) return null;
        Bitmap img = null;
        if (mode == "background")
        {
            img = CapturePrintWindow(hwnd, false);
            if (img != null && IsBlank(img)) { img.Dispose(); img = null; }
            if (img == null) img = CaptureBitBlt(hwnd, Convert.ToInt32(info["width"]), Convert.ToInt32(info["height"]), false);
            return img;
        }
        if (mode == "wgc")
        {
            img = CaptureWgcBitmap(hwnd, false);
            if (img == null) img = CapturePrintWindow(hwnd, false);
            return img;
        }
        if (mode == "fast_screen" || mode == "fast")
        {
            img = CaptureFastScreenBitmap(Convert.ToInt32(info["x"]), Convert.ToInt32(info["y"]), Convert.ToInt32(info["width"]), Convert.ToInt32(info["height"]));
            return img;
        }
        if (mode == "bitblt")
        {
            img = CaptureBitBlt(hwnd, Convert.ToInt32(info["width"]), Convert.ToInt32(info["height"]), false);
        }
        if (img == null && (mode == "auto" || mode == "printwindow"))
        {
            img = CapturePrintWindow(hwnd, false);
            if (img != null && IsBlank(img)) { img.Dispose(); img = null; }
        }
        if (img == null && (mode == "auto" || mode == "screen")) img = CaptureScreen(Convert.ToInt32(info["x"]), Convert.ToInt32(info["y"]),
            Convert.ToInt32(info["width"]), Convert.ToInt32(info["height"]));
        return img;
    }

    private static void RemoveCaptureLocked(int id)
    {
        Bitmap oldBmp;
        if (Captures.TryGetValue(id, out oldBmp))
        {
            try { oldBmp.Dispose(); } catch { }
            Captures.Remove(id);
        }
        CaptureOrder.Remove(id);
        CaptureBgra.Remove(id);
        long bytes;
        if (CaptureBytes.TryGetValue(id, out bytes))
        {
            _totalCaptureBytes = Math.Max(0, _totalCaptureBytes - bytes);
            CaptureBytes.Remove(id);
        }
    }

    private static void EnforceCaptureBudgetLocked()
    {
        // Keep the pair useful for differences when possible. A decoded copy
        // may be regenerated, but the byte ceiling always wins over retention.
        while (Captures.Count > MaxCaptureCount || _totalCaptureBytes > MaxCaptureBudgetBytes)
        {
            int oldest = CaptureOrder.First.Value;
            if (Captures.Count <= 2 && CaptureBgra.Count > 0)
            {
                int id = CaptureBgra.ContainsKey(oldest) ? oldest : CaptureOrder.Last.Value;
                long bytes = CaptureBgra[id].Bgra.LongLength;
                CaptureBgra.Remove(id);
                CaptureBytes[id] -= bytes;
                _totalCaptureBytes -= bytes;
                continue;
            }
            RemoveCaptureLocked(oldest);
        }
    }

    private static int StoreCapture(Bitmap bmp)
    {
        lock (CaptureLock)
        {
            int id = _nextCapture++;
            long bmpBytes = Math.Max(0L, (long)bmp.Width * bmp.Height * 4L);
            if (bmpBytes > MaxCaptureBudgetBytes)
            {
                bmp.Dispose();
                throw new Exception("capture exceeds byte budget; use a smaller region");
            }
            Captures[id] = bmp;
            CaptureBytes[id] = bmpBytes;
            _totalCaptureBytes += bmpBytes;
            CaptureOrder.AddLast(id);
            EnforceCaptureBudgetLocked();
            return id;
        }
    }

    private static void AttachCaptureBgraLocked(int id, ImageData data)
    {
        if (data == null || !Captures.ContainsKey(id)) return;
        ImageData oldData;
        long oldBgraBytes = (CaptureBgra.TryGetValue(id, out oldData) && oldData != null && oldData.Bgra != null)
            ? oldData.Bgra.Length
            : 0L;
        long newBgraBytes = data.Bgra != null ? data.Bgra.Length : 0L;
        CaptureBgra[id] = data;
        long cur = CaptureBytes.ContainsKey(id) ? CaptureBytes[id] : 0L;
        long delta = newBgraBytes - oldBgraBytes;
        CaptureBytes[id] = Math.Max(0L, cur + delta);
        _totalCaptureBytes = Math.Max(0L, _totalCaptureBytes + delta);
        EnforceCaptureBudgetLocked();
    }

    private static int ClearCapturesLocked(int keepCount)
    {
        int keep = Math.Max(0, keepCount);
        int cleared = 0;
        while (Captures.Count > keep)
        {
            RemoveCaptureLocked(CaptureOrder.First.Value);
            cleared++;
        }
        return cleared;
    }

    private static ImageData GetCaptureBgra(int id)
    {
        lock (CaptureLock)
        {
            ImageData cached;
            if (CaptureBgra.TryGetValue(id, out cached)) return cached;
            Bitmap bmp;
            if (!Captures.TryGetValue(id, out bmp)) throw new Exception("截图已失效，请重新截取");
            var data = ToBgra(bmp);
            AttachCaptureBgraLocked(id, data);
            return data;
        }
    }

    private static Dictionary<string, object> ImportCapture(Dictionary<string, object> p)
    {
        string filePath = GetString(p, "filePath").Trim();
        byte[] bytes;
        if (filePath.Length > 0)
        {
            if (!File.Exists(filePath)) throw new Exception("找不到待导入图像文件: " + filePath);
            bytes = File.ReadAllBytes(filePath);
        }
        else
        {
            string b64 = GetString(p, "data").Trim();
            if (b64.Length == 0) throw new Exception("缺少图像 base64 数据或 filePath");
            int comma = b64.IndexOf(',');
            if (comma >= 0 && b64.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) b64 = b64.Substring(comma + 1);
            bytes = Convert.FromBase64String(b64);
        }
        Bitmap bmp = null;
        using (var ms = new MemoryStream(bytes))
        using (var src = new Bitmap(ms))
        {
            bmp = new Bitmap(src.Width, src.Height, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp)) g.DrawImage(src, 0, 0, src.Width, src.Height);
        }
        if (p.ContainsKey("region") && p["region"] != null && Convert.ToString(p["region"]).Trim().Length > 0)
        {
            var r = RegionOf(p, bmp.Width, bmp.Height);
            if (r.Width > 0 && r.Height > 0 && (r.X != 0 || r.Y != 0 || r.Width != bmp.Width || r.Height != bmp.Height))
            {
                var sub = bmp.Clone(r, PixelFormat.Format32bppArgb);
                bmp.Dispose();
                bmp = sub;
            }
        }
        int id = StoreCapture(bmp);
        return Ok("ok", true, "captureId", id, "width", bmp.Width, "height", bmp.Height);
    }

    private static Dictionary<string, object> ProbeWindow(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        if (hwnd == IntPtr.Zero)
        {
            var found = FindWindow(p) as Dictionary<string, object>;
            if (found != null) hwnd = new IntPtr(Convert.ToInt64(found["hwnd"]));
        }
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) throw new Exception("未找到目标窗口");
        var info = WindowInfoOf(hwnd);
        bool iconic = IsIconic(hwnd);
        int cw = Convert.ToInt32(info["client_width"]);
        int ch = Convert.ToInt32(info["client_height"]);
        int lx = 0, ly = 0;
        IntPtr child = ResolveDeepChild(hwnd, Math.Max(1, cw / 2), Math.Max(1, ch / 2), out lx, out ly);
        var cCls = new StringBuilder(256);
        try { GetClassNameW(child, cCls, cCls.Capacity); } catch { }
        string childClass = cCls.ToString();
        string rootClass = Convert.ToString(info["class_name"]);
        bool pwOk = false;
        if (!iconic && cw > 0 && ch > 0)
        {
            Bitmap testBmp = CapturePrintWindow(hwnd, true);
            if (testBmp != null)
            {
                pwOk = !IsBlank(testBmp);
                testBmp.Dispose();
            }
        }
        bool isChromium = rootClass.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0 ||
                          childClass.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0;
        string rec = iconic ? "foreground" : (isChromium ? "cdp" : (pwOk ? "background_msg" : "foreground"));
        string note;
        if (iconic) note = "目标窗口当前已最小化，Windows 最小化后停止重绘；请取消最小化（可被其他窗口遮挡）。";
        else if (isChromium) note = "检测到 Chromium/浏览器内核窗口（" + childClass + "）：推荐优先使用「浏览器 CDP 后台」零干扰通道，或尝试「后台窗口消息」。";
        else if (pwOk) note = "后台 PrintWindow 截屏正常（子句柄类 " + childClass + "），支持「后台窗口消息」免置顶与遮挡穿透运行。";
        else note = "PrintWindow 截屏返回黑帧（可能是独占全屏或受保护渲染），建议使用「前台物理键鼠（防遮挡保护）」。";
        return Ok(
            "ok", true,
            "window", info,
            "child_hwnd", child.ToInt64(),
            "child_class", childClass,
            "print_window_ok", pwOk,
            "minimized", iconic,
            "recommended_mode", rec,
            "note", note
        );
    }

    private static Dictionary<string, object> CheckOcclusionRpc(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        int sx = GetInt(p, "x", 0), sy = GetInt(p, "y", 0);
        IntPtr hitRoot;
        string hitTitle;
        bool occ = CheckOcclusion(hwnd, sx, sy, out hitRoot, out hitTitle);
        return Ok("ok", true, "occluded", occ, "hit_hwnd", hitRoot.ToInt64(), "hit_title", hitTitle);
    }

    private static Dictionary<string, object> CaptureClient(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        string mode = GetString(p, "mode");
        if (mode.Length == 0) mode = "auto";
        bool hdrToSdr = GetBool(p, "hdrToSdr", false) || mode.Equals("hdr", StringComparison.OrdinalIgnoreCase) || mode.Equals("wgc_hdr", StringComparison.OrdinalIgnoreCase);
        string captureMode = mode.Equals("wgc_hdr", StringComparison.OrdinalIgnoreCase) ? "wgc" : (hdrToSdr ? "auto" : mode);
        var bmp = CaptureClientBitmap(hwnd, captureMode);
        if (bmp == null) throw new Exception("截取窗口客户区失败（窗口可能已最小化或使用受保护渲染）");
        if (hdrToSdr) ApplyHdrToSdrLut(bmp, GetDouble(p, "hdrExposure", 0.55));
        if (p.ContainsKey("region") && p["region"] != null && Convert.ToString(p["region"]).Trim().Length > 0)
        {
            var r = RegionOf(p, bmp.Width, bmp.Height);
            if (r.Width > 0 && r.Height > 0 && (r.X != 0 || r.Y != 0 || r.Width != bmp.Width || r.Height != bmp.Height))
            {
                var sub = bmp.Clone(r, PixelFormat.Format32bppArgb);
                bmp.Dispose();
                bmp = sub;
            }
        }
        var info = WindowInfoOf(hwnd);
        var result = new Dictionary<string, object>(info);
        int id = StoreCapture(bmp);
        result["captureId"] = id;
        result["width"] = bmp.Width;
        result["height"] = bmp.Height;
        if (GetBool(p, "encode", false))
        {
            int maxWidth = GetInt(p, "maxWidth", 0);
            bool gridOverlay = GetBool(p, "gridOverlay", false);
            int gridStep = GetInt(p, "gridStep", 100);
            int gridRefW = GetInt(p, "gridRefW", 0);
            int gridRefH = GetInt(p, "gridRefH", 0);
            result["png"] = EncodeBase64(bmp, maxWidth, GetString(p, "format"), GetInt(p, "quality", 90), gridOverlay, gridStep, gridRefW, gridRefH);
            int ew = bmp.Width, eh = bmp.Height;
            if (maxWidth > 0 && bmp.Width > maxWidth) { ew = maxWidth; eh = Math.Max(1, (int)Math.Round(bmp.Height * (double)maxWidth / bmp.Width)); }
            result["encodedWidth"] = ew; result["encodedHeight"] = eh;
            if (gridOverlay) { result["gridOverlay"] = true; result["gridStep"] = gridStep; }
        }
        return result;
    }

    private static Dictionary<string, object> CaptureFull(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        string mode = GetString(p, "mode");
        if (mode.Length == 0) mode = "auto";
        var bmp = CaptureFullBitmap(hwnd, mode);
        if (bmp == null) throw new Exception("截取完整窗口失败");
        var info = WindowInfoOf(hwnd);
        var result = new Dictionary<string, object>(info);
        int id = StoreCapture(bmp);
        result["captureId"] = id;
        result["width"] = bmp.Width;
        result["height"] = bmp.Height;
        if (GetBool(p, "encode", false))
        {
            int maxWidth = GetInt(p, "maxWidth", 0);
            bool gridOverlay = GetBool(p, "gridOverlay", false);
            int gridStep = GetInt(p, "gridStep", 100);
            int gridRefW = GetInt(p, "gridRefW", 0);
            int gridRefH = GetInt(p, "gridRefH", 0);
            result["png"] = EncodeBase64(bmp, maxWidth, GetString(p, "format"), GetInt(p, "quality", 90), gridOverlay, gridStep, gridRefW, gridRefH);
            int ew = bmp.Width, eh = bmp.Height;
            if (maxWidth > 0 && bmp.Width > maxWidth) { ew = maxWidth; eh = Math.Max(1, (int)Math.Round(bmp.Height * (double)maxWidth / bmp.Width)); }
            result["encodedWidth"] = ew; result["encodedHeight"] = eh;
            if (gridOverlay) { result["gridOverlay"] = true; result["gridStep"] = gridStep; }
        }
        return result;
    }

    private static Dictionary<string, object> CaptureDesktopRpc(Dictionary<string, object> p)
    {
        string scope = GetString(p, "scope").Trim().ToLowerInvariant();
        int ox = 0, oy = 0, sw = 0, sh = 0;
        if (scope == "virtual" || scope == "all")
        {
            ox = GetSystemMetrics(76);
            oy = GetSystemMetrics(77);
            sw = GetSystemMetrics(78);
            sh = GetSystemMetrics(79);
        }
        else
        {
            ox = 0;
            oy = 0;
            sw = GetSystemMetrics(0);
            sh = GetSystemMetrics(1);
        }
        if (sw <= 0 || sh <= 0) throw new Exception("无法获取桌面分辨率");
        var bmp = CaptureScreen(ox, oy, sw, sh);
        if (bmp == null) throw new Exception("截取桌面画面失败");
        if (p.ContainsKey("region") && p["region"] != null && Convert.ToString(p["region"]).Trim().Length > 0)
        {
            var r = RegionOf(p, bmp.Width, bmp.Height);
            if (r.Width > 0 && r.Height > 0 && (r.X != 0 || r.Y != 0 || r.Width != bmp.Width || r.Height != bmp.Height))
            {
                var sub = bmp.Clone(r, PixelFormat.Format32bppArgb);
                bmp.Dispose();
                bmp = sub;
                ox += r.X;
                oy += r.Y;
            }
        }
        int id = StoreCapture(bmp);
        var result = new Dictionary<string, object>
        {
            { "ok", true },
            { "scope", (scope == "virtual" || scope == "all") ? "virtual" : "primary" },
            { "captureId", id },
            { "origin_x", ox },
            { "origin_y", oy },
            { "width", bmp.Width },
            { "height", bmp.Height },
        };
        if (GetBool(p, "encode", false))
        {
            int maxWidth = GetInt(p, "maxWidth", 0);
            bool gridOverlay = GetBool(p, "gridOverlay", false);
            int gridStep = GetInt(p, "gridStep", 100);
            int gridRefW = GetInt(p, "gridRefW", 0);
            int gridRefH = GetInt(p, "gridRefH", 0);
            result["png"] = EncodeBase64(bmp, maxWidth, GetString(p, "format"), GetInt(p, "quality", 90), gridOverlay, gridStep, gridRefW, gridRefH);
            int ew = bmp.Width, eh = bmp.Height;
            if (maxWidth > 0 && bmp.Width > maxWidth) { ew = maxWidth; eh = Math.Max(1, (int)Math.Round(bmp.Height * (double)maxWidth / bmp.Width)); }
            result["encodedWidth"] = ew; result["encodedHeight"] = eh;
            if (gridOverlay) { result["gridOverlay"] = true; result["gridStep"] = gridStep; }
        }
        return result;
    }

    private static Dictionary<string, object> Encode(Dictionary<string, object> p)
    {
        int captureId = GetInt(p, "captureId", 0);
        Bitmap bmp;
        if (captureId > 0 && Captures.ContainsKey(captureId)) bmp = Captures[captureId];
        else if (GetHwnd(p) != IntPtr.Zero)
            bmp = GetBool(p, "full", false) ? CaptureFullBitmap(GetHwnd(p), "auto") : CaptureClientBitmap(GetHwnd(p), "auto");
        else throw new Exception("缺少 captureId 或 hwnd");
        if (bmp == null) throw new Exception("没有可用画面");
        int x = GetInt(p, "x", 0), y = GetInt(p, "y", 0), w = GetInt(p, "w", 0), h = GetInt(p, "h", 0);
        if (p.ContainsKey("region") && p["region"] != null)
        {
            var r = RegionOf(p, bmp.Width, bmp.Height);
            x = r.X; y = r.Y; w = r.Width; h = r.Height;
        }
        Bitmap cropped = bmp;
        try
        {
            if (w > 0 && h > 0)
            {
                var rect = new Rectangle(x, y, w, h);
                rect.Intersect(new Rectangle(0, 0, bmp.Width, bmp.Height));
                if (rect.Width <= 0 || rect.Height <= 0) throw new Exception("裁剪区域超出画面");
                cropped = bmp.Clone(rect, PixelFormat.Format32bppArgb);
            }
            string fmt = GetString(p, "format");
            if (fmt.Length == 0) fmt = "png";
            bool gridOverlay = GetBool(p, "gridOverlay", false);
            int gridStep = GetInt(p, "gridStep", 100);
            int gridRefW = GetInt(p, "gridRefW", 0);
            int gridRefH = GetInt(p, "gridRefH", 0);
            int maxWidth = GetInt(p, "maxWidth", 0);
            string png = EncodeBase64(cropped, maxWidth, fmt, GetInt(p, "quality", 90), gridOverlay, gridStep, gridRefW, gridRefH);
            int ew = cropped.Width, eh = cropped.Height;
            if (maxWidth > 0 && cropped.Width > maxWidth) { ew = maxWidth; eh = Math.Max(1, (int)Math.Round(cropped.Height * (double)maxWidth / cropped.Width)); }
            return Ok("png", png, "width", cropped.Width, "height", cropped.Height, "encodedWidth", ew, "encodedHeight", eh, "format", fmt, "gridOverlay", gridOverlay);
        }
        finally
        {
            if (!ReferenceEquals(cropped, bmp)) cropped.Dispose();
            if (captureId <= 0) bmp.Dispose();
        }
    }

    // A consumer owns the mapping from export to acknowledgement, including
    // retries. Expired/failed leases are destroyed, never reused under the same
    // name, so a late reader cannot accidentally open another request's frame.
    private const int MaxShmSlots = 12;
    private const long MaxShmBytes = 128L * 1024L * 1024L;
    private sealed class FrameMapping
    {
        public string Name;
        public MemoryMappedFile File;
        public long Size;
        public long Lease;
        public long Touched;
    }
    private static readonly Dictionary<string, FrameMapping> ShmSlots = new Dictionary<string, FrameMapping>();
    private static readonly object ShmLock = new object();
    private static long _shmSequence;
    private static long _shmBytes;
    private static readonly string ShmPrefix = "Local\\MeoShm_" + Process.GetCurrentProcess().Id + "_" + Guid.NewGuid().ToString("N") + "_";

    private static void DropFrameMapping(FrameMapping mapping)
    {
        if (!ShmSlots.Remove(mapping.Name)) return;
        _shmBytes -= mapping.Size;
        mapping.File.Dispose();
    }

    private static FrameMapping RentFrameMapping(long bytes, long now, bool lease)
    {
        if (bytes <= 8 || bytes > MaxShmBytes) throw new Exception("shm_budget: frame size exceeds byte limit");
        FrameMapping best = null;
        foreach (var slot in new List<FrameMapping>(ShmSlots.Values))
        {
            if (slot.Lease != 0 && now - slot.Touched > TimeSpan.FromMinutes(3).Ticks)
            {
                DropFrameMapping(slot);
                continue;
            }
            if (lease && slot.Lease == 0 && slot.Size >= bytes && (best == null || slot.Size < best.Size)) best = slot;
        }
        if (best == null)
        {
            long size = Math.Max(bytes, 64L * 1024L);
            while (ShmSlots.Count >= MaxShmSlots || _shmBytes + size > MaxShmBytes)
            {
                FrameMapping oldest = null;
                foreach (var slot in ShmSlots.Values)
                    if (slot.Lease <= 0 && (oldest == null || slot.Touched < oldest.Touched)) oldest = slot;
                if (oldest == null) throw new Exception("shm_budget: all frame slots in use");
                DropFrameMapping(oldest);
            }
            string name = ShmPrefix + (++_shmSequence).ToString();
            best = new FrameMapping { Name = name, Size = size, File = MemoryMappedFile.CreateNew(name, size) };
            ShmSlots.Add(name, best);
            _shmBytes += size;
        }
        best.Touched = now;
        // Legacy callers don't acknowledge a frame. Their names are unique and
        // never overwritten, only retired by trim or capacity pressure.
        best.Lease = lease ? ++_shmSequence : -1;
        return best;
    }

    private static Dictionary<string, object> ExportCaptureShm(Dictionary<string, object> p)
    {
        int captureId = GetInt(p, "captureId", 0);
        if (captureId <= 0) throw new Exception("export_capture_shm 缺少 captureId");
        var img = GetCaptureBgra(captureId);
        var region = RegionOf(p, img.W, img.H);
        int rw = region.Width, rh = region.Height;
        int rowBytes = checked(rw * 4);
        long totalBytes = 8L + (long)rowBytes * rh;
        lock (ShmLock)
        {
            var slot = RentFrameMapping(totalBytes, DateTime.UtcNow.Ticks, GetBool(p, "lease", false));
            try
            {
                using (var acc = slot.File.CreateViewAccessor(0, totalBytes, MemoryMappedFileAccess.Write))
                {
                    acc.Write(0, rw);
                    acc.Write(4, rh);
                    if (region.X == 0 && rw == img.W)
                        acc.WriteArray(8, img.Bgra, region.Y * rowBytes, checked(rh * rowBytes));
                    else
                        for (int y = 0; y < rh; y++)
                            acc.WriteArray(8L + (long)y * rowBytes, img.Bgra, ((region.Y + y) * img.W + region.X) * 4, rowBytes);
                }
                return Ok("ok", true, "shmName", slot.Name, "leaseId", slot.Lease, "width", rw, "height", rh,
                          "offsetX", region.X, "offsetY", region.Y, "bytes", totalBytes);
            }
            catch { DropFrameMapping(slot); throw; }
        }
    }

    private static Dictionary<string, object> ReleaseCaptureShm(Dictionary<string, object> p)
    {
        string name = GetString(p, "shmName");
        long id = (long)GetDouble(p, "leaseId", 0);
        lock (ShmLock)
        {
            FrameMapping slot;
            if (id <= 0 || !ShmSlots.TryGetValue(name, out slot) || slot.Lease != id)
                return Ok("ok", true, "released", false);
            if (GetBool(p, "discard", false)) DropFrameMapping(slot);
            else { slot.Lease = 0; slot.Touched = DateTime.UtcNow.Ticks; }
            return Ok("ok", true, "released", true);
        }
    }

    private static int ReleaseIdleShmSlots()
    {
        lock (ShmLock)
        {
            int count = ShmSlots.Count;
            foreach (var slot in new List<FrameMapping>(ShmSlots.Values))
                if (slot.Lease <= 0 || DateTime.UtcNow.Ticks - slot.Touched > TimeSpan.FromMinutes(3).Ticks) DropFrameMapping(slot);
            return count - ShmSlots.Count;
        }
    }

}
