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
    /* ───────────────────── Non-Activating Click-Through HUD Overlay ───────────────────── */

    private sealed class HudOverlayForm : Form
    {
        public string MessageText = "";
        public Color AccentColor = Color.FromArgb(34, 197, 94);
        public DateTime HideAtUtc = DateTime.MaxValue;
        private readonly System.Windows.Forms.Timer _hideTimer;

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // WS_EX_TOPMOST (0x8) | WS_EX_TRANSPARENT (0x20) | WS_EX_TOOLWINDOW (0x80) | WS_EX_NOACTIVATE (0x08000000)
                cp.ExStyle |= 0x080000A8;
                return cp;
            }
        }

        public HudOverlayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(18, 24, 38);
            Opacity = 0.88;
            Size = new Size(420, 38);
            _hideTimer = new System.Windows.Forms.Timer { Interval = 250 };
            _hideTimer.Tick += delegate
            {
                if (Visible && DateTime.UtcNow >= HideAtUtc) Hide();
            };
            _hideTimer.Start();
        }

        public void ApplyContent(string text, Color accent, int ttlMs, string anchor)
        {
            MessageText = text ?? "";
            AccentColor = accent;
            HideAtUtc = ttlMs > 0 ? DateTime.UtcNow.AddMilliseconds(ttlMs) : DateTime.MaxValue;
            using (var g = CreateGraphics())
            using (var font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold))
            {
                SizeF sz = g.MeasureString(MessageText, font);
                int w = Math.Max(220, Math.Min(960, (int)Math.Ceiling(sz.Width) + 48));
                int h = Math.Max(34, (int)Math.Ceiling(sz.Height) + 16);
                Size = new Size(w, h);
            }
            var screen = Screen.PrimaryScreen.WorkingArea;
            int px = (screen.Width - Width) / 2 + screen.X;
            int py = screen.Y + 14;
            if (anchor == "top-right") { px = screen.Right - Width - 18; py = screen.Y + 14; }
            else if (anchor == "bottom-right") { px = screen.Right - Width - 18; py = screen.Bottom - Height - 18; }
            else if (anchor == "bottom-center") { px = (screen.Width - Width) / 2 + screen.X; py = screen.Bottom - Height - 18; }
            Location = new Point(px, py);
            if (!Visible) Show();
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            using (var border = new Pen(Color.FromArgb(95, AccentColor), 1.5f))
                g.DrawRectangle(border, 0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
            using (var dotBrush = new SolidBrush(AccentColor))
                g.FillEllipse(dotBrush, 12, (Height - 10) / 2, 10, 10);
            using (var font = new Font("Microsoft YaHei UI", 10f, FontStyle.Bold))
            using (var textBrush = new SolidBrush(Color.FromArgb(241, 245, 249)))
                g.DrawString(MessageText, font, textBrush, 29, (Height - g.MeasureString(MessageText, font).Height) / 2f);
        }
    }

    private static readonly object HudLock = new object();
    private static HudOverlayForm _hudForm = null;
    private static ManualResetEventSlim _hudReady = null;

    private sealed class DebugOverlayItem
    {
        public string Kind; // "box" | "point"
        public int X, Y, W, H;
        public string Label;
        public Color Color;
    }

    private sealed class DebugOverlayForm : Form
    {
        private readonly List<DebugOverlayItem> _items = new List<DebugOverlayItem>();
        public DateTime HideAtUtc = DateTime.MaxValue;
        private readonly System.Windows.Forms.Timer _hideTimer;

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                // WS_EX_TOPMOST (0x8) | WS_EX_TRANSPARENT (0x20) | WS_EX_TOOLWINDOW (0x80) | WS_EX_NOACTIVATE (0x08000000)
                cp.ExStyle |= 0x080000A8;
                return cp;
            }
        }

        public DebugOverlayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ShowInTaskbar = false;
            DoubleBuffered = true;
            BackColor = Color.Magenta;
            TransparencyKey = Color.Magenta;
            _hideTimer = new System.Windows.Forms.Timer { Interval = 200 };
            _hideTimer.Tick += delegate
            {
                if (Visible && DateTime.UtcNow >= HideAtUtc)
                {
                    _items.Clear();
                    Hide();
                }
            };
            _hideTimer.Start();
        }

        public void ApplyOverlay(Rectangle bounds, List<DebugOverlayItem> items, int ttlMs)
        {
            _items.Clear();
            if (items != null) _items.AddRange(items);
            HideAtUtc = ttlMs > 0 ? DateTime.UtcNow.AddMilliseconds(ttlMs) : DateTime.MaxValue;
            Bounds = bounds;
            if (_items.Count == 0)
            {
                if (Visible) Hide();
                return;
            }
            if (!Visible) Show();
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.SingleBitPerPixelGridFit;
            using (var font = new Font("Consolas", 9f, FontStyle.Bold))
            {
                foreach (var it in _items)
                {
                    if (it.Kind == "point")
                    {
                        using (var pen = new Pen(it.Color, 2f))
                        {
                            g.DrawEllipse(pen, it.X - 7, it.Y - 7, 14, 14);
                            g.DrawLine(pen, it.X - 11, it.Y, it.X + 11, it.Y);
                            g.DrawLine(pen, it.X, it.Y - 11, it.X, it.Y + 11);
                        }
                        if (!string.IsNullOrEmpty(it.Label))
                        {
                            using (var bg = new SolidBrush(Color.FromArgb(20, 24, 36)))
                            using (var fg = new SolidBrush(it.Color))
                            {
                                SizeF sz = g.MeasureString(it.Label, font);
                                g.FillRectangle(bg, it.X + 10, it.Y - 8, sz.Width + 4, sz.Height + 2);
                                g.DrawString(it.Label, font, fg, it.X + 12, it.Y - 7);
                            }
                        }
                    }
                    else
                    {
                        using (var pen = new Pen(it.Color, 2f))
                            g.DrawRectangle(pen, it.X, it.Y, Math.Max(2, it.W), Math.Max(2, it.H));
                        if (!string.IsNullOrEmpty(it.Label))
                        {
                            using (var bg = new SolidBrush(Color.FromArgb(20, 24, 36)))
                            using (var fg = new SolidBrush(it.Color))
                            {
                                SizeF sz = g.MeasureString(it.Label, font);
                                int ly = Math.Max(0, it.Y - (int)Math.Ceiling(sz.Height) - 3);
                                g.FillRectangle(bg, it.X, ly, sz.Width + 4, sz.Height + 2);
                                g.DrawString(it.Label, font, fg, it.X + 2, ly + 1);
                            }
                        }
                    }
                }
            }
        }
    }

    private static DebugOverlayForm _debugOverlayForm = null;

    private static void EnsureHudThread()
    {
        lock (HudLock)
        {
            if (_hudForm != null && !_hudForm.IsDisposed) return;
            _hudReady = new ManualResetEventSlim(false);
            var th = new Thread(delegate ()
            {
                try
                {
                    Application.EnableVisualStyles();
                    _hudForm = new HudOverlayForm();
                    _debugOverlayForm = new DebugOverlayForm();
                    var h1 = _hudForm.Handle;
                    var h2 = _debugOverlayForm.Handle;
                    _hudReady.Set();
                    Application.Run();
                }
                catch { _hudReady.Set(); }
            });
            th.IsBackground = true;
            th.SetApartmentState(ApartmentState.STA);
            th.Start();
            _hudReady.Wait(3000);
        }
    }

    private static Color ParseHexColor(string hex, Color fallback)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(hex)) return fallback;
            return ColorTranslator.FromHtml(hex.Trim());
        }
        catch { return fallback; }
    }

    private static Dictionary<string, object> HudUpdate(Dictionary<string, object> p)
    {
        string text = GetString(p, "text");
        string colorHex = GetString(p, "color");
        string anchor = GetString(p, "anchor").Trim().ToLowerInvariant();
        if (anchor.Length == 0) anchor = "top-center";
        int ttlMs = GetInt(p, "ttlMs", 6000);
        Color accent = ParseHexColor(colorHex, Color.FromArgb(34, 197, 94));
        EnsureHudThread();
        if (_hudForm != null && !_hudForm.IsDisposed && _hudForm.IsHandleCreated)
        {
            _hudForm.BeginInvoke((Action)delegate { _hudForm.ApplyContent(text, accent, ttlMs, anchor); });
            return Ok("ok", true);
        }
        return Ok("ok", false);
    }

    private static Dictionary<string, object> HudHide()
    {
        if (_hudForm != null && !_hudForm.IsDisposed && _hudForm.IsHandleCreated)
        {
            _hudForm.BeginInvoke((Action)delegate { _hudForm.Hide(); });
        }
        return Ok("ok", true);
    }

    private static Dictionary<string, object> HudDrawOverlay(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        int ttlMs = GetInt(p, "ttlMs", 2500);
        Rectangle bounds = Screen.PrimaryScreen.Bounds;
        if (hwnd != IntPtr.Zero && IsWindow(hwnd))
        {
            RECT cr;
            GetClientRect(hwnd, out cr);
            POINT pt = new POINT { X = 0, Y = 0 };
            ClientToScreen(hwnd, ref pt);
            if (cr.Right - cr.Left > 0 && cr.Bottom - cr.Top > 0)
                bounds = new Rectangle(pt.X, pt.Y, cr.Right - cr.Left, cr.Bottom - cr.Top);
        }
        var items = new List<DebugOverlayItem>();
        System.Collections.IEnumerable boxList = (p != null && p.ContainsKey("boxes")) ? (p["boxes"] as System.Collections.IEnumerable) : null;
        if (boxList != null)
        {
            foreach (var obj in boxList)
            {
                var d = obj as Dictionary<string, object>;
                if (d == null) continue;
                items.Add(new DebugOverlayItem
                {
                    Kind = "box",
                    X = GetInt(d, "x", 0),
                    Y = GetInt(d, "y", 0),
                    W = Math.Max(2, GetInt(d, "w", GetInt(d, "width", 20))),
                    H = Math.Max(2, GetInt(d, "h", GetInt(d, "height", 20))),
                    Label = GetString(d, "label"),
                    Color = ParseHexColor(GetString(d, "color"), Color.FromArgb(34, 211, 238)),
                });
            }
        }
        System.Collections.IEnumerable ptList = (p != null && p.ContainsKey("points")) ? (p["points"] as System.Collections.IEnumerable) : null;
        if (ptList != null)
        {
            foreach (var obj in ptList)
            {
                var d = obj as Dictionary<string, object>;
                if (d == null) continue;
                items.Add(new DebugOverlayItem
                {
                    Kind = "point",
                    X = GetInt(d, "x", 0),
                    Y = GetInt(d, "y", 0),
                    Label = GetString(d, "label"),
                    Color = ParseHexColor(GetString(d, "color"), Color.FromArgb(239, 68, 68)),
                });
            }
        }
        EnsureHudThread();
        if (_debugOverlayForm != null && !_debugOverlayForm.IsDisposed && _debugOverlayForm.IsHandleCreated)
        {
            _debugOverlayForm.BeginInvoke((Action)delegate { _debugOverlayForm.ApplyOverlay(bounds, items, ttlMs); });
            return Ok("ok", true, "drawn", items.Count);
        }
        return Ok("ok", false, "drawn", 0);
    }

    private static Dictionary<string, object> HudClearOverlay()
    {
        if (_debugOverlayForm != null && !_debugOverlayForm.IsDisposed && _debugOverlayForm.IsHandleCreated)
        {
            _debugOverlayForm.BeginInvoke((Action)delegate { _debugOverlayForm.ApplyOverlay(Rectangle.Empty, null, 0); });
        }
        return Ok("ok", true);
    }

    private static Dictionary<string, object> SetKeepAwake(Dictionary<string, object> p)
    {
        bool enabled = GetBool(p, "enabled", true);
        bool keepDisplay = GetBool(p, "keepDisplay", true);
        // ES_CONTINUOUS = 0x80000000, ES_SYSTEM_REQUIRED = 0x00000001, ES_DISPLAY_REQUIRED = 0x00000002
        uint flags = 0x80000000u;
        if (enabled)
        {
            flags |= 0x00000001u;
            if (keepDisplay) flags |= 0x00000002u;
        }
        uint prev = SetThreadExecutionState(flags);
        return Ok("ok", prev != 0, "enabled", enabled, "keepDisplay", keepDisplay);
    }

    private static string GetWinClass(IntPtr h)
    {
        if (h == IntPtr.Zero) return "";
        var sb = new StringBuilder(256);
        try { GetClassNameW(h, sb, sb.Capacity); } catch { }
        return sb.ToString();
    }

    private static string GetWinTitle(IntPtr h)
    {
        if (h == IntPtr.Zero) return "";
        int len = 0;
        try { len = GetWindowTextLengthW(h); } catch { }
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 2);
        try { GetWindowTextW(h, sb, sb.Capacity); } catch { }
        return sb.ToString();
    }

    private static Dictionary<string, object> EnsureForegroundUnblocked(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) return Ok("ok", false, "unblocked", false, "reason", "invalid_hwnd");
        bool hasPt = p != null && p.ContainsKey("x") && p.ContainsKey("y") && p["x"] != null && p["y"] != null;
        int cx = hasPt ? GetInt(p, "x", 0) : -1;
        int cy = hasPt ? GetInt(p, "y", 0) : -1;
        bool dismissDialogs = GetBool(p, "dismissDialogs", true);
        int attempts = Math.Max(1, Math.Min(5, GetInt(p, "attempts", 3)));

        uint targetPid = 0;
        GetWindowPid(hwnd, out targetPid);
        int dismissedCount = 0;

        Func<IntPtr> findBlocker = delegate ()
        {
            if (IsIconic(hwnd)) return new IntPtr(-1);
            IntPtr fg = GetForegroundWindow();
            uint fgPid = 0;
            if (fg != IntPtr.Zero) GetWindowPid(fg, out fgPid);
            if (fg == IntPtr.Zero || (fg != hwnd && fgPid != targetPid)) return fg;
            if (hasPt)
            {
                POINT sp = new POINT { X = cx, Y = cy };
                ClientToScreen(hwnd, ref sp);
                IntPtr under = WindowFromPoint(sp);
                IntPtr root = under != IntPtr.Zero ? GetAncestor(under, 2) : IntPtr.Zero; // GA_ROOT = 2
                if (root != IntPtr.Zero && root != hwnd)
                {
                    uint rPid = 0;
                    GetWindowPid(root, out rPid);
                    if (rPid != targetPid) return root;
                }
            }
            return IntPtr.Zero;
        };

        IntPtr blocker = IntPtr.Zero;
        for (int a = 0; a < attempts; a++)
        {
            blocker = findBlocker();
            if (blocker == IntPtr.Zero)
                return Ok("ok", true, "unblocked", true, "dismissed", dismissedCount);

            if (blocker != new IntPtr(-1) && dismissDialogs && IsWindowVisible(blocker) && GetWinClass(blocker) == "#32770")
            {
                PostMessageW(blocker, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
                dismissedCount++;
                Thread.Sleep(80);
            }
            if (IsIconic(hwnd)) ShowWindow(hwnd, 9); // SW_RESTORE
            FocusWindow(hwnd);
            SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_TOPMOST
            SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_NOTOPMOST
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            Thread.Sleep(90);
        }
        blocker = findBlocker();
        bool unblocked = blocker == IntPtr.Zero;
        return Ok(
            "ok", true,
            "unblocked", unblocked,
            "dismissed", dismissedCount,
            "blockerClass", blocker != IntPtr.Zero && blocker != new IntPtr(-1) ? GetWinClass(blocker) : "",
            "blockerTitle", blocker != IntPtr.Zero && blocker != new IntPtr(-1) ? GetWinTitle(blocker) : ""
        );
    }

    private static byte[] _hdrLutCache = null;
    private static double _hdrLutExposure = -1.0;

    private static byte[] BuildHdrToSdrLut(double exposure)
    {
        if (_hdrLutCache != null && Math.Abs(_hdrLutExposure - exposure) < 1e-4) return _hdrLutCache;
        byte[] lut = new byte[256];
        // Chilliant linear-to-sRGB exposure tone-mapping curve for AutoHDR over-bright SDR captures
        double exp = Math.Max(0.15, Math.Min(1.5, exposure));
        for (int i = 0; i < 256; i++)
        {
            double lin = Math.Pow(i / 255.0, 2.2) * exp;
            if (lin > 1.0) lin = 1.0;
            double r2 = Math.Sqrt(lin);
            double r4 = Math.Sqrt(r2);
            double r8 = Math.Sqrt(r4);
            double srgb = 0.662002687 * r2 + 0.684122060 * r4 - 0.323583601 * r8 - 0.0225411470 * lin;
            int val = (int)Math.Round(Math.Max(0.0, Math.Min(1.0, srgb)) * 255.0);
            lut[i] = (byte)val;
        }
        _hdrLutCache = lut;
        _hdrLutExposure = exposure;
        return lut;
    }

    private static void ApplyHdrToSdrLut(Bitmap bmp, double exposure)
    {
        if (bmp == null) return;
        byte[] lut = BuildHdrToSdrLut(exposure);
        Rectangle rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        BitmapData bd = bmp.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try
        {
            int stride = Math.Abs(bd.Stride);
            int w = bmp.Width;
            int h = bmp.Height;
            int rowBytes = w * 4;
            byte[] rowBuf = new byte[rowBytes]; // single-row Gen0 buffer (no 8-15MB LOH alloc)
            long basePtr = bd.Scan0.ToInt64();
            for (int y = 0; y < h; y++)
            {
                IntPtr rowPtr = new IntPtr(basePtr + (long)y * bd.Stride);
                Marshal.Copy(rowPtr, rowBuf, 0, rowBytes);
                for (int x = 0; x < rowBytes; x += 4)
                {
                    rowBuf[x] = lut[rowBuf[x]];
                    rowBuf[x + 1] = lut[rowBuf[x + 1]];
                    rowBuf[x + 2] = lut[rowBuf[x + 2]];
                }
                Marshal.Copy(rowBuf, 0, rowPtr, rowBytes);
            }
        }
        finally
        {
            bmp.UnlockBits(bd);
        }
    }

    private static void ApplyOcrPreprocess(Bitmap bmp, bool invert, double contrast, bool brightText)
    {
        if (!invert && contrast <= 1.01 && !brightText) return;
        Rectangle rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        BitmapData bd = bmp.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try
        {
            int bytes = Math.Abs(bd.Stride) * bmp.Height;
            byte[] buf = new byte[bytes];
            Marshal.Copy(bd.Scan0, buf, 0, bytes);
            int stride = bd.Stride;
            int w = bmp.Width;
            int h = bmp.Height;
            for (int y = 0; y < h; y++)
            {
                int row = y * stride;
                for (int x = 0; x < w; x++)
                {
                    int idx = row + x * 4;
                    double b = buf[idx];
                    double g = buf[idx + 1];
                    double r = buf[idx + 2];
                    if (brightText)
                    {
                        double luma = 0.299 * r + 0.587 * g + 0.114 * b;
                        double maxC = Math.Max(r, Math.Max(g, b));
                        double minC = Math.Min(r, Math.Min(g, b));
                        double sat = maxC > 1.0 ? (maxC - minC) / maxC : 0.0;
                        // Bright low-saturation text -> dark ink on white background for Windows OCR
                        double score = luma * (1.0 - sat * 0.45);
                        int ink = (int)Math.Round(255.0 - Math.Max(0.0, Math.Min(255.0, (score - 125.0) * 2.4)));
                        buf[idx] = (byte)ink;
                        buf[idx + 1] = (byte)ink;
                        buf[idx + 2] = (byte)ink;
                    }
                    else
                    {
                        if (contrast > 1.01)
                        {
                            r = (r - 128.0) * contrast + 128.0;
                            g = (g - 128.0) * contrast + 128.0;
                            b = (b - 128.0) * contrast + 128.0;
                        }
                        if (invert)
                        {
                            r = 255.0 - r;
                            g = 255.0 - g;
                            b = 255.0 - b;
                        }
                        buf[idx] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(b)));
                        buf[idx + 1] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(g)));
                        buf[idx + 2] = (byte)Math.Max(0, Math.Min(255, (int)Math.Round(r)));
                    }
                }
            }
            Marshal.Copy(buf, 0, bd.Scan0, bytes);
        }
        finally
        {
            bmp.UnlockBits(bd);
        }
    }

    private static Dictionary<string, object> DetectGameViewport(Dictionary<string, object> p)
    {
        Bitmap bmp = GetCapture(p);
        int w = bmp.Width;
        int h = bmp.Height;
        int maxTopScan = Math.Min(96, Math.Max(0, h / 5));
        int xStart = Math.Max(0, (int)(w * 0.18));
        int xEnd = Math.Min(w - 1, (int)(w * 0.72));
        int xStep = Math.Max(1, (xEnd - xStart) / 64);

        Rectangle rect = new Rectangle(0, 0, w, h);
        BitmapData bd = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        int topOffset = 0;
        int bottomOffset = 0;
        int leftOffset = 0;
        int rightOffset = 0;
        bool isEmbeddedTitlebar = false;
        try
        {
            int stride = bd.Stride;
            long basePtr = bd.Scan0.ToInt64();

            // 1. Detect contiguous uniform/smooth-gradient top bar (Chrome/Edge/Electron PWA titlebar)
            // Reads sampled pixels directly from locked scanlines (zero 8-15MB LOH copy!).
            double prevR = 0, prevG = 0, prevB = 0;
            bool hasPrev = false;
            int solidRun = 0;
            for (int y = 0; y < maxTopScan; y++)
            {
                long rowPtr = basePtr + (long)y * stride;
                double sumR = 0, sumG = 0, sumB = 0;
                double adjSum = 0;
                int adjCnt = 0;
                int count = 0;
                int lastR = 0, lastG = 0, lastB = 0;
                for (int x = xStart; x <= xEnd; x += xStep)
                {
                    int px = Marshal.ReadInt32(new IntPtr(rowPtr + x * 4));
                    int b = px & 0xFF, g = (px >> 8) & 0xFF, r = (px >> 16) & 0xFF;
                    sumB += b; sumG += g; sumR += r;
                    if (count > 0)
                    {
                        adjSum += Math.Abs(b - lastB) + Math.Abs(g - lastG) + Math.Abs(r - lastR);
                        adjCnt++;
                    }
                    lastB = b; lastG = g; lastR = r;
                    count++;
                }
                if (count == 0) break;
                double meanR = sumR / count, meanG = sumG / count, meanB = sumB / count;
                double meanAdj = adjCnt > 0 ? adjSum / (adjCnt * 3.0) : 0.0;
                bool rowSmooth = meanAdj < 4.5;
                if (!rowSmooth)
                {
                    // Allow 1-2px top window frame border at y=0..1 before titlebar starts
                    if (y <= 1 && solidRun == 0) continue;
                    break;
                }
                if (!hasPrev)
                {
                    prevR = meanR; prevG = meanG; prevB = meanB;
                    hasPrev = true;
                    solidRun = y + 1;
                }
                else
                {
                    double stepDiff = Math.Abs(meanR - prevR) + Math.Abs(meanG - prevG) + Math.Abs(meanB - prevB);
                    if (stepDiff <= 38.0)
                    {
                        prevR = meanR; prevG = meanG; prevB = meanB;
                        solidRun = y + 1;
                    }
                    else if (solidRun >= 18)
                    {
                        // Stop right at the sharp color jump from titlebar into game viewport
                        if (stepDiff <= 90.0 && y < maxTopScan - 1)
                        {
                            // Check if this single row is a 1px divider line
                            solidRun = y + 1;
                        }
                        break;
                    }
                    else
                    {
                        // Reset if y=0..2 was just a bright/dark window border
                        if (y <= 2)
                        {
                            prevR = meanR; prevG = meanG; prevB = meanB;
                            solidRun = y + 1;
                            continue;
                        }
                        break;
                    }
                }
            }
            if (solidRun >= 18 && solidRun <= 84)
            {
                topOffset = solidRun;
                isEmbeddedTitlebar = true;
            }

            // 2. Detect pure black letterbox bars on bottom / left / right
            int maxBottomScan = Math.Min(160, h / 5);
            for (int dy = 0; dy < maxBottomScan; dy++)
            {
                int y = h - 1 - dy;
                long rowPtr = basePtr + (long)y * stride;
                int dark = 0, total = 0;
                for (int x = xStart; x <= xEnd; x += xStep)
                {
                    int px = Marshal.ReadInt32(new IntPtr(rowPtr + x * 4));
                    if ((px & 0xFF) < 12 && ((px >> 8) & 0xFF) < 12 && ((px >> 16) & 0xFF) < 12) dark++;
                    total++;
                }
                if (total > 0 && dark >= total * 0.96) bottomOffset++;
                else break;
            }
            int yStartL = topOffset + Math.Max(0, (h - topOffset - bottomOffset) / 6);
            int yEndL = h - bottomOffset - Math.Max(1, (h - topOffset - bottomOffset) / 6);
            int yStepL = Math.Max(1, (yEndL - yStartL) / 48);
            int maxSideScan = Math.Min(320, w / 5);
            for (int x = 0; x < maxSideScan; x++)
            {
                int dark = 0, total = 0;
                for (int y = yStartL; y < yEndL; y += yStepL)
                {
                    int px = Marshal.ReadInt32(new IntPtr(basePtr + (long)y * stride + x * 4));
                    if ((px & 0xFF) < 12 && ((px >> 8) & 0xFF) < 12 && ((px >> 16) & 0xFF) < 12) dark++;
                    total++;
                }
                if (total > 0 && dark >= total * 0.96) leftOffset++;
                else break;
            }
            for (int dx = 0; dx < maxSideScan; dx++)
            {
                int x = w - 1 - dx;
                int dark = 0, total = 0;
                for (int y = yStartL; y < yEndL; y += yStepL)
                {
                    int px = Marshal.ReadInt32(new IntPtr(basePtr + (long)y * stride + x * 4));
                    if ((px & 0xFF) < 12 && ((px >> 8) & 0xFF) < 12 && ((px >> 16) & 0xFF) < 12) dark++;
                    total++;
                }
                if (total > 0 && dark >= total * 0.96) rightOffset++;
                else break;
            }
        }
        finally
        {
            bmp.UnlockBits(bd);
        }

        int gameW = Math.Max(1, w - leftOffset - rightOffset);
        int gameH = Math.Max(1, h - topOffset - bottomOffset);
        return Ok(
            "ok", true,
            "width", w,
            "height", h,
            "topOffset", topOffset,
            "bottomOffset", bottomOffset,
            "leftOffset", leftOffset,
            "rightOffset", rightOffset,
            "gameX", leftOffset,
            "gameY", topOffset,
            "gameW", gameW,
            "gameH", gameH,
            "aspectRatio", Math.Round((double)gameW / gameH, 4),
            "isEmbeddedTitlebar", isEmbeddedTitlebar
        );
    }

    private static Dictionary<string, object> SaveOcrCrop(Dictionary<string, object> p)
    {
        Bitmap bmp = GetCapture(p);
        string outPath = GetString(p, "outPath").Trim();
        if (outPath.Length == 0)
        {
            outPath = Path.Combine(Path.GetTempPath(), "flowforge_ocr_" + Guid.NewGuid().ToString("N") + ".png");
        }
        string regionStr = GetString(p, "region").Trim();
        var region = RegionOf(p, bmp.Width, bmp.Height);
        bool isCropped = regionStr.Length > 0 && (region.Width < bmp.Width || region.Height < bmp.Height || region.X > 0 || region.Y > 0);
        int scale = GetInt(p, "scale", 0);
        if (scale <= 0)
        {
            if (region.Width < 200 && region.Height < 80) scale = 3;
            else if (region.Width < 500 && region.Height < 140) scale = 2;
            else scale = 1;
        }
        scale = Math.Max(1, Math.Min(6, scale));
        int pad = (p.ContainsKey("pad") && p["pad"] != null) ? Math.Max(0, Math.Min(128, GetInt(p, "pad", 0))) : (isCropped ? 16 : 0);

        string preprocess = GetString(p, "preprocess").Trim().ToLowerInvariant();
        bool invert = GetBool(p, "invert", false) || preprocess == "invert" || preprocess == "invert_contrast";
        bool brightText = preprocess == "bright_text";
        double contrast = GetDouble(p, "contrast", 0.0);
        if (contrast <= 0.0)
        {
            if (preprocess == "contrast" || preprocess == "invert_contrast") contrast = 1.65;
            else contrast = 1.0;
        }
        bool needPreprocess = invert || brightText || contrast > 1.01;

        Bitmap cropped = null;
        Bitmap work = null;
        try
        {
            cropped = bmp.Clone(region, PixelFormat.Format32bppArgb);
            if (scale == 1 && pad == 0 && !needPreprocess)
            {
                cropped.Save(outPath, ImageFormat.Png);
                return Ok("ok", true, "path", outPath, "offsetX", region.X, "offsetY", region.Y, "scale", 1, "pad", 0, "width", cropped.Width, "height", cropped.Height);
            }
            if (needPreprocess)
            {
                ApplyOcrPreprocess(cropped, invert, contrast, brightText);
            }
            if (scale == 1 && pad == 0)
            {
                cropped.Save(outPath, ImageFormat.Png);
                return Ok("ok", true, "path", outPath, "offsetX", region.X, "offsetY", region.Y, "scale", 1, "pad", 0, "width", cropped.Width, "height", cropped.Height);
            }
            int sw = cropped.Width * scale;
            int sh = cropped.Height * scale;
            int fw = sw + pad * 2;
            int fh = sh + pad * 2;
            Color bg = (invert || brightText) ? Color.White : cropped.GetPixel(0, 0);
            work = new Bitmap(fw, fh, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(work))
            {
                g.Clear(bg);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(cropped, new Rectangle(pad, pad, sw, sh), new Rectangle(0, 0, cropped.Width, cropped.Height), GraphicsUnit.Pixel);
            }
            work.Save(outPath, ImageFormat.Png);
            return Ok("ok", true, "path", outPath, "offsetX", region.X, "offsetY", region.Y, "scale", scale, "pad", pad, "width", fw, "height", fh);
        }
        finally
        {
            if (work != null) work.Dispose();
            if (cropped != null) cropped.Dispose();
        }
    }

    private static Dictionary<string, object> ReleaseCapture(Dictionary<string, object> p)
    {
        int id = GetInt(p, "captureId", 0);
        lock (CaptureLock)
        {
            RemoveCaptureLocked(id);
        }
        return Ok("ok", true);
    }

    private static string EncodePngBase64(Bitmap bmp, int maxWidth)
    {
        return EncodeBase64(bmp, maxWidth, "png", 90);
    }

    private static void DrawCoordinateGrid(Bitmap bmp, int refW, int refH, int step)
    {
        if (bmp == null || bmp.Width < 32 || bmp.Height < 32) return;
        int rw = refW > 0 ? refW : bmp.Width;
        int rh = refH > 0 ? refH : bmp.Height;
        int st = Math.Max(20, Math.Min(1000, step > 0 ? step : 100));
        double sx = (double)bmp.Width / Math.Max(1, rw);
        double sy = (double)bmp.Height / Math.Max(1, rh);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.None;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.SingleBitPerPixelGridFit;
            using (var minorPen = new Pen(Color.FromArgb(95, 0, 235, 255), 1f))
            using (var majorPen = new Pen(Color.FromArgb(165, 255, 215, 0), 1f))
            using (var bgBrush = new SolidBrush(Color.FromArgb(175, 10, 14, 22)))
            using (var minorText = new SolidBrush(Color.FromArgb(235, 150, 245, 255)))
            using (var majorText = new SolidBrush(Color.FromArgb(250, 255, 230, 80)))
            using (var font = new Font("Consolas", 9f, FontStyle.Bold, GraphicsUnit.Pixel))
            {
                int majorInterval = st * 5;
                for (int lx = st; lx < rw; lx += st)
                {
                    int px = (int)Math.Round(lx * sx);
                    if (px <= 0 || px >= bmp.Width) continue;
                    bool major = (lx % majorInterval == 0);
                    g.DrawLine(major ? majorPen : minorPen, px, 0, px, bmp.Height);
                    string lbl = lx.ToString();
                    var sz = g.MeasureString(lbl, font);
                    int tx = Math.Min(bmp.Width - (int)sz.Width - 2, px + 2);
                    g.FillRectangle(bgBrush, tx - 1, 2, sz.Width + 2, sz.Height);
                    g.DrawString(lbl, font, major ? majorText : minorText, tx, 2);
                }
                for (int ly = st; ly < rh; ly += st)
                {
                    int py = (int)Math.Round(ly * sy);
                    if (py <= 0 || py >= bmp.Height) continue;
                    bool major = (ly % majorInterval == 0);
                    g.DrawLine(major ? majorPen : minorPen, 0, py, bmp.Width, py);
                    string lbl = ly.ToString();
                    var sz = g.MeasureString(lbl, font);
                    int ty = Math.Min(bmp.Height - (int)sz.Height - 2, py + 2);
                    g.FillRectangle(bgBrush, 2, ty - 1, sz.Width + 2, sz.Height);
                    g.DrawString(lbl, font, major ? majorText : minorText, 2, ty);
                }
                string badge = rw + "x" + rh + " grid=" + st;
                var bsz = g.MeasureString(badge, font);
                g.FillRectangle(bgBrush, bmp.Width - bsz.Width - 6, bmp.Height - bsz.Height - 4, bsz.Width + 4, bsz.Height + 2);
                g.DrawString(badge, font, majorText, bmp.Width - bsz.Width - 4, bmp.Height - bsz.Height - 3);
            }
        }
    }

    private static string EncodeBase64(Bitmap bmp, int maxWidth, string format, int quality, bool gridOverlay = false, int gridStep = 100, int gridRefW = 0, int gridRefH = 0)
    {
        Bitmap work = bmp;
        try
        {
            if (maxWidth > 0 && bmp.Width > maxWidth)
            {
                int nw = maxWidth;
                int nh = Math.Max(1, (int)Math.Round(bmp.Height * (double)nw / bmp.Width));
                work = new Bitmap(nw, nh, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(work))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, 0, 0, nw, nh);
                }
            }
            else if (gridOverlay)
            {
                work = new Bitmap(bmp.Width, bmp.Height, PixelFormat.Format32bppArgb);
                using (var g = Graphics.FromImage(work))
                {
                    g.DrawImage(bmp, 0, 0, bmp.Width, bmp.Height);
                }
            }
            if (gridOverlay)
            {
                DrawCoordinateGrid(work, gridRefW > 0 ? gridRefW : bmp.Width, gridRefH > 0 ? gridRefH : bmp.Height, gridStep);
            }
            using (var ms = new MemoryStream())
            {
                string fmt = (format ?? "png").Trim().ToLowerInvariant();
                if (fmt == "jpeg" || fmt == "jpg")
                {
                    ImageCodecInfo jpeg = null;
                    foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
                        if (codec.MimeType == "image/jpeg") { jpeg = codec; break; }
                    var ps = new EncoderParameters(1);
                    try
                    {
                        ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)Math.Max(10, Math.Min(100, quality)));
                        work.Save(ms, jpeg, ps);
                    }
                    finally { ps.Dispose(); }
                }
                else work.Save(ms, ImageFormat.Png);
                return Convert.ToBase64String(ms.ToArray());
            }
        }
        finally { if (!ReferenceEquals(work, bmp)) work.Dispose(); }
    }

    private static Dictionary<string, object> CropImage(Dictionary<string, object> p)
    {
        string b64 = GetString(p, "image");
        if (string.IsNullOrEmpty(b64)) throw new Exception("缺少图片数据");
        byte[] bytes = Convert.FromBase64String(b64);
        using (var ms = new MemoryStream(bytes))
        using (var src = new Bitmap(ms))
        {
            int x = Math.Max(0, Math.Min(GetInt(p, "x", 0), src.Width - 1));
            int y = Math.Max(0, Math.Min(GetInt(p, "y", 0), src.Height - 1));
            int w = Math.Max(1, Math.Min(GetInt(p, "w", src.Width), src.Width - x));
            int h = Math.Max(1, Math.Min(GetInt(p, "h", src.Height), src.Height - y));
            using (var crop = src.Clone(new Rectangle(x, y, w, h), PixelFormat.Format32bppArgb))
            {
                string format = GetString(p, "format");
                if (format.Length == 0) format = "png";
                string data = EncodeBase64(crop, GetInt(p, "maxWidth", 0), format, GetInt(p, "quality", 92));
                return Ok("image", data, "width", w, "height", h, "format", format);
            }
        }
    }

}
