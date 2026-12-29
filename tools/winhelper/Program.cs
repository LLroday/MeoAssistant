using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// FlowForge 的本机 Windows 辅助进程：窗口捕获、图像识别、OCR 取图、键鼠输入、剪贴板。
// 与 Node 之间使用逐行 JSON，能力协商后图像导入可附带定长二进制数据。
internal static partial class Program
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
    private static readonly object WriteLock = new object();
    private static readonly object CaptureLock = new object();
    private static readonly object TemplateLock = new object();
    private static readonly object SendInputLock = new object();
    private static readonly object HotkeyLock = new object();
    private static int _abortInputSeq;
    private static int AbortInputSequence { get { return System.Threading.Thread.VolatileRead(ref _abortInputSeq); } }
    private static bool _hotkeysEnabled = false;
    private static bool _hotkeyThreadStarted = false;
    private static List<HotkeyBinding> _hotkeyBindings = new List<HotkeyBinding>();
    private static readonly Random Rng = new Random();

    private class HotkeyBinding
    {
        public string Action;
        public string Combo;
        public int MainVk;
        public bool NeedCtrl;
        public bool NeedAlt;
        public bool NeedShift;
        public bool NeedWin;
        public bool WasDown;
    }
    private static readonly Dictionary<int, Bitmap> Captures = new Dictionary<int, Bitmap>();
    private static readonly Dictionary<int, ImageData> CaptureBgra = new Dictionary<int, ImageData>();
    private static readonly Dictionary<int, long> CaptureBytes = new Dictionary<int, long>();
    private static readonly LinkedList<int> CaptureOrder = new LinkedList<int>();
    private static long _totalCaptureBytes = 0;
    private static int _nextCapture = 1;
    private const int MaxCaptureCount = 12;
    private const long MaxCaptureBudgetBytes = 128L * 1024L * 1024L;
    private static readonly Dictionary<string, Bitmap> TemplateCache = new Dictionary<string, Bitmap>();
    private static readonly Dictionary<string, long> TemplateBytes = new Dictionary<string, long>();
    private static readonly Queue<string> TemplateOrder = new Queue<string>();
    private static long _totalTemplateBytes = 0;
    private const int MaxTemplateCount = 64;
    private const long MaxTemplateBudgetBytes = 64L * 1024L * 1024L;
    private static readonly HashSet<string> AsyncMethods = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "click", "drag", "mouse_move", "key", "combo", "text",
        "bg_click", "bg_drag", "bg_move", "bg_scroll", "bg_key", "bg_combo", "bg_text"
    };

    private static void Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        EnableDpiAwareness();
        var wire = new FrameWire(Console.OpenStandardInput());
        for (;;)
        {
            string line;
            try { line = wire.ReadLine(); }
            catch (IOException) { return; }
            if (line == null) return;
            line = line.Trim().TrimStart('\ufeff');
            if (line.Length == 0) continue;
            Dictionary<string, object> req;
            try { req = Json.Deserialize<Dictionary<string, object>>(line); }
            catch (Exception ex) { WriteError(null, "PARSE_ERROR", ex.Message); continue; }
            object id = null;
            req.TryGetValue("id", out id);
            string method = GetString(req, "method");
            Dictionary<string, object> p = GetDict(req, "params");
            object size;
            if (req.TryGetValue("attachmentBytes", out size))
            {
                // Never resume parsing commands from an untrusted payload tail.
                if (method != "import_capture" || !(size is int)) {
                    WriteError(id, "FRAME_ERROR", "不支持的图像附件");
                    return;
                }
                try { wire.ReadFrame((int)size); }
                catch (Exception ex) { WriteError(id, "FRAME_ERROR", ex.Message); return; }
                try { WriteOk(id, ImportCaptureBytes(p, _importScratch, (int)size)); }
                catch (Exception ex) { WriteError(id, "HELPER_ERROR", ex.Message); }
                continue;
            }
            if (AsyncMethods.Contains(method))
            {
                object reqId = id;
                string reqMethod = method;
                Dictionary<string, object> reqParams = p;
                System.Threading.ThreadPool.QueueUserWorkItem(_ =>
                {
                    try
                    {
                        object res = Dispatch(reqMethod, reqParams);
                        WriteOk(reqId, res);
                    }
                    catch (Exception ex)
                    {
                        WriteError(reqId, "HELPER_ERROR", ex.Message);
                    }
                });
            }
            else
            {
                try
                {
                    object result = Dispatch(method, p);
                    WriteOk(id, result);
                }
                catch (Exception ex)
                {
                    WriteError(id, "HELPER_ERROR", ex.Message);
                }
            }
        }
    }

    private static object Dispatch(string method, Dictionary<string, object> p)
    {
        switch ((method ?? "").ToLowerInvariant())
        {
            case "ping": return new Dictionary<string, object> { { "ok", true }, { "pid", System.Diagnostics.Process.GetCurrentProcess().Id }, { "shmLeases", true }, { "importBinary", true } };
            case "list_windows": return new Dictionary<string, object> { { "windows", ListWindows() } };
            case "find_window": return FindWindow(p);
            case "window_info": return WindowInfoOf(GetHwnd(p));
            case "focus_window": return new Dictionary<string, object> { { "ok", FocusWindow(GetHwnd(p)) } };
            case "send_to_back": return new Dictionary<string, object> { { "ok", SendWindowToBack(GetHwnd(p)) } };
            case "resize_window": return ResizeWindow(p);
            case "capture_client": return CaptureClient(p);
            case "capture_full": return CaptureFull(p);
            case "capture_screen": return CaptureDesktopRpc(p);
            case "import_capture": return ImportCapture(p);
            case "probe_window": return ProbeWindow(p);
            case "check_occlusion": return CheckOcclusionRpc(p);
            case "encode": return Encode(p);
            case "export_capture_shm": return ExportCaptureShm(p);
            case "release_capture_shm": return ReleaseCaptureShm(p);
            case "detect_game_viewport": return DetectGameViewport(p);
            case "save_ocr_crop": return SaveOcrCrop(p);
            case "crop_image": return CropImage(p);
            case "release_capture": return ReleaseCapture(p);
            case "trim_memory": return TrimMemoryRpc(p);
            case "memory_stats": return MemoryStatsRpc();
            case "register_image": return RegisterImage(p);
            case "match_template": return MatchTemplate(p);
            case "hsv_blob_analyze": return HsvBlobAnalyze(p);
            case "measure_bar": return MeasureBar(p);
            case "measure_radial": return MeasureRadial(p);
            case "hsv_ratio": return HsvRatioRpc(p);
            case "flash_spike_reset": return FlashSpikeReset(p);
            case "roi_diff_reset": return RoiDiffReset(p);
            case "grid_stats": return GridStatsRpc(p);
            case "cursor_state": return CursorStateRpc(p);
            case "last_input_info": return LastInputInfoRpc();
            case "audio_start": return AudioStartRpc(p);
            case "audio_stop": return AudioStopRpc(p);
            case "audio_status": return AudioStatusRpc(p);
            case "audio_reset": return AudioResetRpc(p);
            case "audio_register_template": return AudioRegisterTemplateRpc(p);
            case "audio_rms_spike": return AudioRmsSpikeCheck(p);
            case "audio_band_energy": return AudioBandEnergyCheck(p);
            case "audio_template_match": return AudioTemplateMatchCheck(p);
            case "audio_analyze_wav": return AudioAnalyzeWavRpc(p);
            case "audio_set_process_mute": return AudioSetProcessMuteRpc(p);
            case "audio_get_process_mute": return AudioGetProcessMuteRpc(p);
            case "wgc_status": return WgcStatusRpc();
            case "detect_card_strip": return DetectCardStrip(p);
            case "detect_slot_occupancy": return DetectSlotOccupancy(p);
            case "find_color": return FindColor(p);
            case "color_ratio": return ColorRatio(p);
            case "check_pixels": return CheckPixels(p);
            case "read_pixel": return ReadPixel(p);
            case "compare": return Compare(p);
            case "region_diff": return RegionDiff(p);
            case "scan": return Scan(p);
            case "bench": return Bench(p);
            case "mouse_move": return MouseMove(p);
            case "mouse_relative": return MouseRelative(p);
            case "mouse_button": return MouseButton(p);
            case "click": return Click(p);
            case "drag": return Drag(p);
            case "key": return KeyAction(p);
            case "combo": return Combo(p);
            case "text": return TypeText(p);
            case "scroll": return Scroll(p);
            case "bg_click": return BgClick(p);
            case "bg_move": return BgMove(p);
            case "bg_drag": return BgDrag(p);
            case "bg_scroll": return BgScroll(p);
            case "bg_key": return BgKeyAction(p);
            case "bg_combo": return BgCombo(p);
            case "bg_text": return BgTypeText(p);
            case "clipboard_get": return new Dictionary<string, object> { { "text", GetClipboard() } };
            case "clipboard_set": return new Dictionary<string, object> { { "ok", SetClipboard(GetString(p, "text")) } };
            case "cursor_pos": return CursorPos();
            case "get_key_states": return GetKeyStates(p);
            case "set_hotkeys": return SetHotkeys(p);
            case "set_mouse_axis_lock": return SetMouseAxisLock(p);
            case "get_mouse_axis_lock": return GetMouseAxisLock();
            case "hud_update": return HudUpdate(p);
            case "hud_hide": return HudHide();
            case "hud_draw_overlay": return HudDrawOverlay(p);
            case "hud_clear_overlay": return HudClearOverlay();
            case "set_keep_awake": return SetKeepAwake(p);
            case "ensure_foreground_unblocked": return EnsureForegroundUnblocked(p);
            case "beep": MessageBeep(0); return new Dictionary<string, object> { { "ok", true } };
            case "shutdown": StopMouseAxisLockInternal(); Environment.Exit(0); return null;
            default: throw new Exception("Unknown method: " + method);
        }
    }

    /* ───────────────────────── JSON helpers ───────────────────────── */

    private static string GetString(Dictionary<string, object> d, string key)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return "";
        return Convert.ToString(d[key]);
    }

    private static bool GetBool(Dictionary<string, object> d, string key, bool def)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
        object v = d[key];
        if (v is bool) return (bool)v;
        return Convert.ToString(v).Trim().ToLowerInvariant() == "true";
    }

    private static double GetDouble(Dictionary<string, object> d, string key, double def)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
        try { return Convert.ToDouble(d[key]); } catch { return def; }
    }

    private static int GetInt(Dictionary<string, object> d, string key, int def)
    {
        return (int)Math.Round(GetDouble(d, key, def));
    }

    private static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
    {
        if (d == null || !d.ContainsKey(key) || d[key] == null) return new Dictionary<string, object>();
        return d[key] as Dictionary<string, object> ?? new Dictionary<string, object>();
    }

    private static IntPtr GetHwnd(Dictionary<string, object> p)
    {
        long v = (long)GetDouble(p, "hwnd", 0);
        return new IntPtr(v);
    }

    private static void WriteOk(object id, object result)
    {
        var d = new Dictionary<string, object> { { "jsonrpc", "2.0" }, { "id", id }, { "ok", true }, { "result", result } };
        string payload = Json.Serialize(d);
        lock (WriteLock)
        {
            Console.WriteLine(payload);
            Console.Out.Flush();
        }
    }

    private static void WriteError(object id, string code, string message)
    {
        var d = new Dictionary<string, object> { { "jsonrpc", "2.0" }, { "id", id }, { "ok", false }, { "errorCode", code }, { "error", message } };
        string payload = Json.Serialize(d);
        lock (WriteLock)
        {
            Console.WriteLine(payload);
            Console.Out.Flush();
        }
    }

    private static Dictionary<string, object> Ok(params object[] pairs)
    {
        var d = new Dictionary<string, object>();
        for (int i = 0; i + 1 < pairs.Length; i += 2) d[Convert.ToString(pairs[i])] = pairs[i + 1];
        return d;
    }

    /* ───────────────────────── DPI / Win32 ───────────────────────── */

    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")] private static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();

    private static void EnableDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] private struct SIZE { public int CX, CY; }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr hWnd, ref POINT point);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern IntPtr ChildWindowFromPointEx(IntPtr hWndParent, POINT pt, uint uFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
    [DllImport("user32.dll", EntryPoint = "GetWindowThreadProcessId")] private static extern uint GetWindowPid(IntPtr hWnd, out uint processId);
    [DllImport("kernel32.dll")] private static extern uint SetThreadExecutionState(uint esFlags);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool MoveWindow(IntPtr hWnd, int x, int y, int width, int height, bool repaint);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetWindowDC(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hdc);
    [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int width, int height, IntPtr hdcSrc, int xSrc, int ySrc, int rop);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
    [DllImport("kernel32.dll")] private static extern bool MessageBeep(uint type);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetProcessWorkingSetSize(IntPtr hProcess, IntPtr dwMinimumWorkingSetSize, IntPtr dwMaximumWorkingSetSize);
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] private static extern uint MapVirtualKeyW(uint code, uint mapType);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] inputs, int cbSize);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);

    private static void WriteEvent(string eventName, Dictionary<string, object> fields)
    {
        var d = new Dictionary<string, object> { { "jsonrpc", "2.0" }, { "event", eventName } };
        if (fields != null)
        {
            foreach (var kv in fields) d[kv.Key] = kv.Value;
        }
        string payload = Json.Serialize(d);
        lock (WriteLock)
        {
            Console.WriteLine(payload);
            Console.Out.Flush();
        }
    }

    private static HotkeyBinding ParseHotkeyBinding(string action, string combo)
    {
        string raw = (combo ?? "").Trim();
        if (raw.Length == 0) return null;
        var b = new HotkeyBinding { Action = action, Combo = raw };
        string[] parts = raw.Split('+');
        int mainVk = 0;
        for (int i = 0; i < parts.Length; i++)
        {
            string tok = parts[i].Trim();
            if (tok.Length == 0) continue;
            string low = tok.ToLowerInvariant();
            if (low == "ctrl" || low == "control") { b.NeedCtrl = true; continue; }
            if (low == "alt" || low == "menu") { b.NeedAlt = true; continue; }
            if (low == "shift") { b.NeedShift = true; continue; }
            if (low == "win" || low == "meta" || low == "super") { b.NeedWin = true; continue; }
            int[] resolved = ResolveVk(tok);
            if (resolved[0] != 0) mainVk = resolved[0];
        }
        if (mainVk == 0) return null;
        b.MainVk = mainVk;
        return b;
    }

    private static bool IsVkDown(int vk)
    {
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    private static Dictionary<string, object> SetHotkeys(Dictionary<string, object> p)
    {
        bool enabled = GetBool(p, "enabled", true);
        var list = new List<HotkeyBinding>();
        if (p != null)
        {
            foreach (var kv in p)
            {
                string act = kv.Key;
                if (string.IsNullOrWhiteSpace(act) || string.Equals(act, "enabled", StringComparison.OrdinalIgnoreCase)) continue;
                string combo = kv.Value != null ? Convert.ToString(kv.Value).Trim() : "";
                if (combo.Length == 0) continue;
                HotkeyBinding b = ParseHotkeyBinding(act, combo);
                if (b != null) list.Add(b);
            }
        }
        lock (HotkeyLock)
        {
            _hotkeysEnabled = enabled;
            _hotkeyBindings = list;
            if (!_hotkeyThreadStarted && enabled && list.Count > 0)
            {
                _hotkeyThreadStarted = true;
                var th = new System.Threading.Thread(HotkeyPollLoop);
                th.IsBackground = true;
                th.Start();
            }
        }
        return Ok("ok", true, "enabled", enabled, "count", list.Count);
    }

    private static Dictionary<string, object> GetKeyStates(Dictionary<string, object> p)
    {
        var states = new Dictionary<string, object>();
        var keys = new List<string>();
        if (p != null && p.ContainsKey("keys") && p["keys"] != null)
        {
            var arr = p["keys"] as System.Collections.IEnumerable;
            if (arr != null && !(p["keys"] is string))
            {
                foreach (object item in arr)
                {
                    if (item == null) continue;
                    string s = Convert.ToString(item).Trim();
                    if (s.Length > 0) keys.Add(s);
                }
            }
            else
            {
                string raw = Convert.ToString(p["keys"]);
                foreach (string part in raw.Split(new[] { ',', ';', ' ' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    if (part.Trim().Length > 0) keys.Add(part.Trim());
                }
            }
        }
        if (keys.Count == 0)
        {
            keys.AddRange(new[] { "space", "ctrl", "shift", "alt", "w", "a", "s", "d", "t" });
        }
        for (int i = 0; i < keys.Count; i++)
        {
            string k = keys[i];
            string low = k.ToLowerInvariant();
            bool down = false;
            if (low == "ctrl" || low == "control")
                down = IsVkDown(0x11) || IsVkDown(0xA2) || IsVkDown(0xA3);
            else if (low == "shift")
                down = IsVkDown(0x10) || IsVkDown(0xA0) || IsVkDown(0xA1);
            else if (low == "alt" || low == "menu")
                down = IsVkDown(0x12) || IsVkDown(0xA4) || IsVkDown(0xA5);
            else if (low == "win" || low == "meta")
                down = IsVkDown(0x5B) || IsVkDown(0x5C);
            else if (low == "lbutton" || low == "mouse_left")
                down = IsVkDown(0x01);
            else if (low == "rbutton" || low == "mouse_right")
                down = IsVkDown(0x02);
            else if (low == "mbutton" || low == "mouse_middle")
                down = IsVkDown(0x04);
            else
            {
                int[] resolved = ResolveVk(k);
                if (resolved[0] > 0) down = IsVkDown(resolved[0]);
            }
            states[k] = down;
        }
        return Ok("ok", true, "states", states);
    }

    private static void HotkeyPollLoop()
    {
        while (true)
        {
            try
            {
                bool enabled;
                List<HotkeyBinding> bindings;
                lock (HotkeyLock)
                {
                    enabled = _hotkeysEnabled;
                    bindings = _hotkeyBindings;
                }
                if (enabled && bindings != null && bindings.Count > 0)
                {
                    bool ctrlDown = IsVkDown(0x11) || IsVkDown(0xA2) || IsVkDown(0xA3);
                    bool altDown = IsVkDown(0x12) || IsVkDown(0xA4) || IsVkDown(0xA5);
                    bool shiftDown = IsVkDown(0x10) || IsVkDown(0xA0) || IsVkDown(0xA1);
                    bool winDown = IsVkDown(0x5B) || IsVkDown(0x5C);
                    for (int i = 0; i < bindings.Count; i++)
                    {
                        HotkeyBinding b = bindings[i];
                        bool match = IsVkDown(b.MainVk)
                            && (ctrlDown == b.NeedCtrl)
                            && (altDown == b.NeedAlt)
                            && (shiftDown == b.NeedShift)
                            && (winDown == b.NeedWin);
                        if (match && !b.WasDown)
                        {
                            b.WasDown = true;
                            if (b.Action == "stop_active" || b.Action == "stop_all")
                            {
                                System.Threading.Interlocked.Increment(ref _abortInputSeq);
                            }
                            WriteEvent("hotkey", Ok("action", b.Action, "combo", b.Combo));
                        }
                        else if (!match && b.WasDown)
                        {
                            b.WasDown = false;
                        }
                    }
                }
            }
            catch { }
            System.Threading.Thread.Sleep(25);
        }
    }

}
