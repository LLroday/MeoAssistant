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
    /* ───────────────────────── Windows ───────────────────────── */

    private static bool IsCloaked(IntPtr hwnd)
    {
        try
        {
            int v;
            return DwmGetWindowAttribute(hwnd, 14, out v, sizeof(int)) == 0 && v != 0;
        }
        catch { return false; }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static readonly bool _selfElevated = CheckSelfElevated();

    private static bool CheckSelfElevated()
    {
        try
        {
            using (var id = System.Security.Principal.WindowsIdentity.GetCurrent())
            {
                return new System.Security.Principal.WindowsPrincipal(id)
                    .IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
            }
        }
        catch { return false; }
    }

    private static bool IsTargetUipiBlocked(uint pid)
    {
        if (_selfElevated || pid == 0) return false;
        try
        {
            if (pid == (uint)Process.GetCurrentProcess().Id) return false;
            IntPtr h = OpenProcess(0x0400 /* PROCESS_QUERY_INFORMATION */, false, pid);
            if (h != IntPtr.Zero)
            {
                CloseHandle(h);
                return false;
            }
            return Marshal.GetLastWin32Error() == 5; // ERROR_ACCESS_DENIED => higher integrity / elevated target
        }
        catch { return false; }
    }

    private static Dictionary<string, object> WindowInfoOf(IntPtr hwnd)
    {
        if (!IsWindow(hwnd)) return null;
        int len = GetWindowTextLengthW(hwnd);
        var title = new StringBuilder(Math.Max(2, len + 1));
        GetWindowTextW(hwnd, title, title.Capacity);
        var cls = new StringBuilder(256);
        try { GetClassNameW(hwnd, cls, cls.Capacity); } catch { }
        RECT r; GetWindowRect(hwnd, out r);
        RECT cr; GetClientRect(hwnd, out cr);
        var pt = new POINT { X = 0, Y = 0 };
        ClientToScreen(hwnd, ref pt);
        IntPtr fg = GetForegroundWindow();
        uint pid = 0;
        string procName = "";
        try
        {
            GetWindowPid(hwnd, out pid);
            if (pid > 0)
            {
                using (var proc = Process.GetProcessById((int)pid))
                {
                    procName = proc.ProcessName ?? "";
                }
            }
        }
        catch { }
        bool uipiBlocked = IsTargetUipiBlocked(pid);
        return Ok(
            "hwnd", hwnd.ToInt64(),
            "title", title.ToString(),
            "class_name", cls.ToString(),
            "pid", (int)pid,
            "process_name", procName,
            "self_elevated", _selfElevated,
            "uipi_blocked", uipiBlocked,
            "x", r.Left, "y", r.Top,
            "width", Math.Max(0, r.Right - r.Left), "height", Math.Max(0, r.Bottom - r.Top),
            "client_x", pt.X, "client_y", pt.Y,
            "client_width", Math.Max(0, cr.Right - cr.Left), "client_height", Math.Max(0, cr.Bottom - cr.Top),
            "minimized", IsIconic(hwnd),
            "foreground", hwnd == fg
        );
    }

    private static List<object> ListWindows()
    {
        var outList = new List<object>();
        var seen = new HashSet<long>();
        EnumWindows((hwnd, lparam) =>
        {
            try
            {
                if (!IsWindowVisible(hwnd)) return true;
                var info = WindowInfoOf(hwnd);
                if (info == null) return true;
                string title = Convert.ToString(info["title"]);
                if (title.Trim().Length == 0) return true;
                int w = Convert.ToInt32(info["width"]);
                int h = Convert.ToInt32(info["height"]);
                if (w < 40 || h < 40) return true;
                if (IsCloaked(hwnd)) return true;
                long key = hwnd.ToInt64();
                if (seen.Contains(key)) return true;
                seen.Add(key);
                outList.Add(info);
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        outList.Sort((a, b) =>
        {
            var da = (Dictionary<string, object>)a;
            var db = (Dictionary<string, object>)b;
            int fa = Convert.ToBoolean(da["foreground"]) ? 0 : 1;
            int fb = Convert.ToBoolean(db["foreground"]) ? 0 : 1;
            if (fa != fb) return fa - fb;
            return string.Compare(Convert.ToString(da["title"]), Convert.ToString(db["title"]), StringComparison.OrdinalIgnoreCase);
        });
        return outList;
    }

    private static object FindWindow(Dictionary<string, object> p)
    {
        IntPtr reqHwnd = GetHwnd(p);
        if (reqHwnd != IntPtr.Zero)
        {
            return WindowInfoOf(reqHwnd);
        }
        string title = GetString(p, "title").Trim();
        string classFilter = GetString(p, "class_name").Trim().ToLowerInvariant();
        string procFilter = GetString(p, "process_name").Trim().ToLowerInvariant();
        if (procFilter.EndsWith(".exe")) procFilter = procFilter.Substring(0, procFilter.Length - 4);
        bool exactTitle = GetBool(p, "exact_title", false);
        int minWidth = Math.Max(0, GetInt(p, "minWidth", 0));
        int minHeight = Math.Max(0, GetInt(p, "minHeight", 0));
        if (title.Length == 0 && classFilter.Length == 0 && procFilter.Length == 0)
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero) return null;
            var fgInfo = WindowInfoOf(fg);
            if (fgInfo == null) return null;
            if ((minWidth > 0 && Convert.ToInt32(fgInfo["width"]) < minWidth) ||
                (minHeight > 0 && Convert.ToInt32(fgInfo["height"]) < minHeight)) return null;
            return fgInfo;
        }
        string needle = title.ToLowerInvariant();
        var candidates = new List<Dictionary<string, object>>();
        var exact = new List<Dictionary<string, object>>();
        EnumWindows((hwnd, lparam) =>
        {
            if (!IsWindowVisible(hwnd)) return true;
            var info = WindowInfoOf(hwnd);
            if (info == null) return true;
            string t = Convert.ToString(info["title"]) ?? "";
            string tTrim = t.Trim().ToLowerInvariant();
            if (needle.Length > 0 && tTrim.Length == 0) return true;
            if (classFilter.Length > 0)
            {
                string c = (Convert.ToString(info["class_name"]) ?? "").Trim().ToLowerInvariant();
                if (!c.Contains(classFilter)) return true;
            }
            if (procFilter.Length > 0)
            {
                string pn = (Convert.ToString(info["process_name"]) ?? "").Trim().ToLowerInvariant();
                if (pn.EndsWith(".exe")) pn = pn.Substring(0, pn.Length - 4);
                if (pn != procFilter && !pn.Contains(procFilter)) return true;
            }
            int w = Convert.ToInt32(info["width"]);
            int h = Convert.ToInt32(info["height"]);
            Rectangle work = Screen.FromHandle(hwnd).WorkingArea;
            int effMinW = minWidth > 0 ? Math.Min(minWidth, Math.Max(200, (int)Math.Floor(work.Width * 0.72))) : 0;
            int effMinH = minHeight > 0 ? Math.Min(minHeight, Math.Max(150, (int)Math.Floor(work.Height * 0.72))) : 0;
            if (effMinW > 0 && w < effMinW) return true;
            if (effMinH > 0 && h < effMinH) return true;
            if (needle.Length == 0)
            {
                candidates.Add(info);
            }
            else if (tTrim == needle)
            {
                exact.Add(info);
                candidates.Add(info);
            }
            else if (!exactTitle && t.ToLowerInvariant().Contains(needle))
            {
                candidates.Add(info);
            }
            return true;
        }, IntPtr.Zero);
        var pool = exact.Count > 0 ? exact : candidates;
        if (pool.Count == 0) return null;
        pool.Sort((a, b) =>
        {
            bool ma = Convert.ToBoolean(a["minimized"]);
            bool mb = Convert.ToBoolean(b["minimized"]);
            if (ma != mb) return ma ? 1 : -1;
            long areaA = (long)Convert.ToInt32(a["client_width"]) * Convert.ToInt32(a["client_height"]);
            long areaB = (long)Convert.ToInt32(b["client_width"]) * Convert.ToInt32(b["client_height"]);
            if (areaA != areaB) return areaB.CompareTo(areaA);
            bool fa = Convert.ToBoolean(a["foreground"]);
            bool fb = Convert.ToBoolean(b["foreground"]);
            if (fa != fb) return fa ? -1 : 1;
            return 0;
        });
        return pool[0];
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);
    [DllImport("user32.dll")] private static extern bool IsHungAppWindow(IntPtr hWnd);

    /// <summary>
    /// PrintWindow and focus changes wait for the target's UI thread without a time limit, and the RPC loop
    /// handles one request at a time, so one frozen window would stall every later request.
    /// IsHungAppWindow alone only turns true after 5 s, hence the bounded WM_NULL probe.
    /// </summary>
    private const uint ResponsiveProbeMs = 1500;

    private static bool IsWindowResponsive(IntPtr hwnd)
    {
        if (IsHungAppWindow(hwnd)) return false;
        IntPtr ignored;
        IntPtr sent = SendMessageTimeoutW(hwnd, 0 /* WM_NULL */, IntPtr.Zero, IntPtr.Zero, 0x0002 /* SMTO_ABORTIFHUNG */, ResponsiveProbeMs, out ignored);
        if (sent != IntPtr.Zero) return true;
        // Other failures (e.g. access denied) say nothing about whether the window is frozen.
        return Marshal.GetLastWin32Error() != 1460 /* ERROR_TIMEOUT */ && !IsHungAppWindow(hwnd);
    }

    private static bool FocusWindow(IntPtr hwnd)
    {
        try
        {
            if (!IsWindow(hwnd)) return false;
            if (!IsWindowResponsive(hwnd)) return GetForegroundWindow() == hwnd;
            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, 9);
                System.Threading.Thread.Sleep(150);
            }
            IntPtr fg = GetForegroundWindow();
            uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, IntPtr.Zero) : 0;
            uint targetThread = GetWindowThreadProcessId(hwnd, IntPtr.Zero);
            uint curThread = GetCurrentThreadId();
            bool attachedFg = false;
            bool attachedTarget = false;
            if (fgThread != 0 && fgThread != curThread)
                attachedFg = AttachThreadInput(curThread, fgThread, true);
            if (targetThread != 0 && targetThread != curThread && targetThread != fgThread)
                attachedTarget = AttachThreadInput(curThread, targetThread, true);
            try
            {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attachedTarget) AttachThreadInput(curThread, targetThread, false);
                if (attachedFg) AttachThreadInput(curThread, fgThread, false);
            }
            if (GetForegroundWindow() != hwnd)
            {
                // Brief benign Alt tap clears Windows foreground-lock heuristics.
                try
                {
                    Send(new[] { KeyInputFor(0x12, false, false), KeyInputFor(0x12, true, false) });
                }
                catch { }
                System.Threading.Thread.Sleep(30);
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            System.Threading.Thread.Sleep(80);
            return GetForegroundWindow() == hwnd;
        }
        catch { return false; }
    }

    private static bool SendWindowToBack(IntPtr hwnd)
    {
        try
        {
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsIconic(hwnd)) return false;
            // HWND_BOTTOM = 1, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE = 0x0013 (keeps window unminimized for PrintWindow)
            return SetWindowPos(hwnd, new IntPtr(1), 0, 0, 0, 0, 0x0013);
        }
        catch { return false; }
    }

    private static Dictionary<string, object> ResizeWindow(Dictionary<string, object> p)
    {
        IntPtr hwnd = GetHwnd(p);
        if (!IsWindow(hwnd)) throw new Exception("无效的窗口句柄");
        int targetW = Math.Max(1, GetInt(p, "clientWidth", 0));
        int targetH = Math.Max(1, GetInt(p, "clientHeight", 0));
        bool restore = GetBool(p, "restore", true);
        bool noActivate = GetBool(p, "noActivate", false);
        if (IsIconic(hwnd) || (restore && IsZoomed(hwnd)))
        {
            ShowWindow(hwnd, noActivate ? 4 : 9);
            System.Threading.Thread.Sleep(250);
        }
        RECT wr; GetWindowRect(hwnd, out wr);
        RECT cr; GetClientRect(hwnd, out cr);
        int curW = Math.Max(0, cr.Right - cr.Left);
        int curH = Math.Max(0, cr.Bottom - cr.Top);
        int frameW = Math.Max(0, (wr.Right - wr.Left) - curW);
        int frameH = Math.Max(0, (wr.Bottom - wr.Top) - curH);

        Rectangle work = Screen.FromHandle(hwnd).WorkingArea;
        int maxClientW = Math.Max(200, work.Width - frameW);
        int maxClientH = Math.Max(200, work.Height - frameH);
        int fitW = targetW;
        int fitH = targetH;
        bool clamped = false;
        if (targetW > maxClientW || targetH > maxClientH)
        {
            double s = Math.Min((double)maxClientW / targetW, (double)maxClientH / targetH);
            fitW = Math.Max(200, (int)Math.Round(targetW * s));
            fitH = Math.Max(200, (int)Math.Round(targetH * s));
            clamped = true;
        }
        int winW = fitW + frameW;
        int winH = fitH + frameH;
        int posX = Math.Max(work.Left, Math.Min(wr.Left, work.Right - winW));
        int posY = Math.Max(work.Top, Math.Min(wr.Top, work.Bottom - winH));

        bool insideWork = wr.Left >= work.Left && wr.Top >= work.Top && wr.Right <= work.Right && wr.Bottom <= work.Bottom;
        if (Math.Abs(curW - fitW) <= 2 && Math.Abs(curH - fitH) <= 2 && insideWork)
        {
            return Ok(
                "ok", true, "resized", false, "clamped", clamped,
                "requested_width", targetW, "requested_height", targetH,
                "client_width", curW, "client_height", curH,
                "scale_x", Math.Round((double)curW / targetW, 6),
                "scale_y", Math.Round((double)curH / targetH, 6),
                "work_width", work.Width, "work_height", work.Height
            );
        }

        if (noActivate)
        {
            SetWindowPos(hwnd, IntPtr.Zero, posX, posY, winW, winH, 0x0014);
        }
        else
        {
            MoveWindow(hwnd, posX, posY, winW, winH, true);
        }
        System.Threading.Thread.Sleep(260);
        GetWindowRect(hwnd, out wr);
        GetClientRect(hwnd, out cr);
        int afterW = Math.Max(0, cr.Right - cr.Left);
        int afterH = Math.Max(0, cr.Bottom - cr.Top);
        int actualWinW = Math.Max(0, wr.Right - wr.Left);
        int actualWinH = Math.Max(0, wr.Bottom - wr.Top);
        if (wr.Left < work.Left || wr.Top < work.Top || wr.Right > work.Right || wr.Bottom > work.Bottom)
        {
            int fixX = Math.Max(work.Left, Math.Min(wr.Left, work.Right - actualWinW));
            int fixY = Math.Max(work.Top, Math.Min(wr.Top, work.Bottom - actualWinH));
            if (fixX != wr.Left || fixY != wr.Top)
            {
                SetWindowPos(hwnd, IntPtr.Zero, fixX, fixY, 0, 0, noActivate ? 0x0015u : 0x0005u);
                System.Threading.Thread.Sleep(80);
                GetClientRect(hwnd, out cr);
                afterW = Math.Max(0, cr.Right - cr.Left);
                afterH = Math.Max(0, cr.Bottom - cr.Top);
            }
        }
        bool sizeOk = afterW > 0 && afterH > 0 && (clamped
            ? (afterW <= work.Width + 16 && afterH <= work.Height + 16)
            : (Math.Abs(afterW - fitW) <= 4 && Math.Abs(afterH - fitH) <= 4));
        return Ok(
            "ok", sizeOk, "resized", true, "clamped", clamped,
            "requested_width", targetW, "requested_height", targetH,
            "client_width", afterW, "client_height", afterH,
            "scale_x", Math.Round((double)afterW / targetW, 6),
            "scale_y", Math.Round((double)afterH / targetH, 6),
            "work_width", work.Width, "work_height", work.Height
        );
    }

}
