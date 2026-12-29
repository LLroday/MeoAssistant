using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

internal static partial class Program
{
    /* ───────────────── GAP-144: Pure COM/WinRT Windows.Graphics.Capture (WGC) ───────────────── */
    // Captures occluded/background DX11/DX12/Vulkan/Browser windows at 2-5ms without foreground focus.
    // Zero external NuGet dependencies — pure COM/WinRT vtable interop compatible with .NET 4.x.

    private const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
    private const int WGC_PIXEL_FORMAT_B8G8R8A8_UNORM = 87;
    private const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

    private static readonly Guid IID_IGraphicsCaptureItemInterop = new Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356");
    private static readonly Guid IID_IGraphicsCaptureItem = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    private static readonly Guid IID_IDirect3D11CaptureFramePoolStatics2 = new Guid("589B103F-6BBC-5DF5-A991-02E28B3B66D5");
    private static readonly Guid IID_IGraphicsCaptureSession2 = new Guid("2C39AE40-7D2E-5044-804E-8B6799D4CF9E");
    private static readonly Guid IID_IGraphicsCaptureSession3 = new Guid("F2CDD966-22AE-5EA1-9596-39289448C782");
    private static readonly Guid IID_IDirect3DDxgiInterfaceAccess = new Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1");
    private static readonly Guid IID_IClosable = new Guid("30D5A829-7FA4-4026-83BB-D75BAE4EA99E");

    [StructLayout(LayoutKind.Sequential)]
    private struct WgcSizeInt32
    {
        public int Width;
        public int Height;
    }

    [DllImport("combase.dll", PreserveSig = true)]
    private static extern int RoInitialize(int initType);

    [DllImport("combase.dll", PreserveSig = true)]
    private static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string sourceString, uint length, out IntPtr hstring);

    [DllImport("combase.dll", PreserveSig = true)]
    private static extern int WindowsDeleteString(IntPtr hstring);

    [DllImport("combase.dll", PreserveSig = true)]
    private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

    [DllImport("d3d11.dll", PreserveSig = true)]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

    [DllImport("dwmapi.dll", PreserveSig = true)]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcCreateForWindow(IntPtr self, IntPtr hwnd, ref Guid riid, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcItemGetSize(IntPtr self, out WgcSizeInt32 size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcCreateFreeThreaded(IntPtr self, IntPtr device, int pixelFormat, int numberOfBuffers, WgcSizeInt32 size, out IntPtr framePool);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcFrameGetSystemRelativeTime(IntPtr self, out long ticks);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcTryGetNextFrame(IntPtr self, out IntPtr frame);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcCreateSession(IntPtr self, IntPtr item, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcStartCapture(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcPutBool(IntPtr self, byte value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcFrameGetSurface(IntPtr self, out IntPtr surface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcFrameGetContentSize(IntPtr self, out WgcSizeInt32 size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcGetInterface(IntPtr self, ref Guid iid, out IntPtr result);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelWgcClose(IntPtr self);

    private static readonly object WgcLock = new object();
    private static bool _wgcRoInitialized = false;
    private static IntPtr _wgcHwnd = IntPtr.Zero;
    private static IntPtr _wgcD3dDevice = IntPtr.Zero;
    private static IntPtr _wgcD3dContext = IntPtr.Zero;
    private static IntPtr _wgcWinrtDevice = IntPtr.Zero;
    private static IntPtr _wgcItem = IntPtr.Zero;
    private static IntPtr _wgcFramePool = IntPtr.Zero;
    private static IntPtr _wgcSession = IntPtr.Zero;
    private static IntPtr _wgcStaging = IntPtr.Zero;
    private static int _wgcSurfaceW = 0;
    private static int _wgcSurfaceH = 0;
    private static bool _wgcHasFrame = false;
    private static bool _wgcSoftware = false;
    private static uint _wgcPid, _wgcThread;
    private static int _wgcClientW, _wgcClientH, _wgcWindowW, _wgcWindowH;
    private static string _wgcSessionKey;
    private static long _wgcSeq, _wgcTime;
    private static byte[] _wgcReuseBuf = null;
    private static string _wgcLastError = "";

    private static void SafeCloseAndRelease(ref IntPtr ptr)
    {
        if (ptr == IntPtr.Zero) return;
        try
        {
            Guid iidClose = IID_IClosable;
            IntPtr closable;
            if (ComMethod<DelQueryInterface>(ptr, 0)(ptr, ref iidClose, out closable) == 0 && closable != IntPtr.Zero)
            {
                try { ComMethod<DelWgcClose>(closable, 6)(closable); } catch { }
                SafeComRelease(ref closable);
            }
        }
        catch { }
        SafeComRelease(ref ptr);
    }

    private static void DisposeWgcSessionLocked()
    {
        SafeCloseAndRelease(ref _wgcSession);
        SafeCloseAndRelease(ref _wgcFramePool);
        SafeComRelease(ref _wgcItem);
        SafeComRelease(ref _wgcStaging);
        _wgcHwnd = IntPtr.Zero;
        _wgcSurfaceW = 0;
        _wgcSurfaceH = 0;
        _wgcSessionKey = null;
        _wgcSeq = _wgcTime = 0;
        _wgcHasFrame = false;
    }

    private static void DisposeWgcAllLocked()
    {
        DisposeWgcSessionLocked();
        SafeCloseAndRelease(ref _wgcWinrtDevice);
        SafeComRelease(ref _wgcD3dContext);
        SafeComRelease(ref _wgcD3dDevice);
        _wgcSoftware = false;
    }

    private static bool ReleaseIdleWgc()
    {
        lock (WgcLock)
        {
            bool wasActive = (_wgcSession != IntPtr.Zero || _wgcD3dDevice != IntPtr.Zero || _wgcStaging != IntPtr.Zero || _wgcReuseBuf != null);
            DisposeWgcAllLocked();
            _wgcReuseBuf = null;
            return wasActive;
        }
    }

    private static IntPtr GetWinrtFactory(string className, Guid iid)
    {
        IntPtr hstr = IntPtr.Zero;
        try
        {
            int hr = WindowsCreateString(className, (uint)className.Length, out hstr);
            if (hr < 0 || hstr == IntPtr.Zero) return IntPtr.Zero;
            IntPtr factory;
            Guid g = iid;
            hr = RoGetActivationFactory(hstr, ref g, out factory);
            return hr >= 0 ? factory : IntPtr.Zero;
        }
        finally
        {
            if (hstr != IntPtr.Zero) WindowsDeleteString(hstr);
        }
    }

    private static bool EnsureWgcDeviceLocked()
    {
        if (!_wgcRoInitialized)
        {
            try { RoInitialize(1); } catch { }
            _wgcRoInitialized = true;
        }
        if (_wgcD3dDevice != IntPtr.Zero && _wgcD3dContext != IntPtr.Zero && _wgcWinrtDevice != IntPtr.Zero)
            return true;

        DisposeWgcAllLocked();
        IntPtr dxgiDev = IntPtr.Zero;
        try
        {
            int featureLevel;
            int hr = D3D11CreateDevice(
                IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                IntPtr.Zero, 0, D3D11_SDK_VERSION,
                out _wgcD3dDevice, out featureLevel, out _wgcD3dContext);
            if (hr < 0 || _wgcD3dDevice == IntPtr.Zero)
            {
                // Fallback to WARP software rasterizer on headless/VM Windows machines without hardware GPU
                const int D3D_DRIVER_TYPE_WARP = 5;
                SafeComRelease(ref _wgcD3dContext);
                SafeComRelease(ref _wgcD3dDevice);
                _wgcSoftware = true;
                hr = D3D11CreateDevice(
                    IntPtr.Zero, D3D_DRIVER_TYPE_WARP, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    IntPtr.Zero, 0, D3D11_SDK_VERSION,
                    out _wgcD3dDevice, out featureLevel, out _wgcD3dContext);
            }
            if (hr < 0 || _wgcD3dDevice == IntPtr.Zero)
            {
                _wgcLastError = "WGC D3D11CreateDevice 失败: 0x" + hr.ToString("X8");
                DisposeWgcAllLocked();
                return false;
            }
            Guid iidDxgi = IID_IDXGIDevice;
            hr = ComMethod<DelQueryInterface>(_wgcD3dDevice, 0)(_wgcD3dDevice, ref iidDxgi, out dxgiDev);
            if (hr < 0 || dxgiDev == IntPtr.Zero)
            {
                _wgcLastError = "WGC QI IDXGIDevice 失败";
                DisposeWgcAllLocked();
                return false;
            }
            hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDev, out _wgcWinrtDevice);
            if (hr < 0 || _wgcWinrtDevice == IntPtr.Zero)
            {
                _wgcLastError = "CreateDirect3D11DeviceFromDXGIDevice 失败: 0x" + hr.ToString("X8");
                DisposeWgcAllLocked();
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            _wgcLastError = "WGC 设备初始化异常: " + ex.Message;
            DisposeWgcAllLocked();
            return false;
        }
        finally
        {
            SafeComRelease(ref dxgiDev);
        }
    }

    private static bool EnsureWgcSessionLocked(IntPtr hwnd)
    {
        uint pid;
        uint thread = GetWindowPid(hwnd, out pid);
        RECT client, window;
        if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsIconic(hwnd) || thread == 0 || pid == 0 ||
            !GetClientRect(hwnd, out client) || !GetWindowRect(hwnd, out window) ||
            client.Right <= client.Left || client.Bottom <= client.Top)
        {
            DisposeWgcSessionLocked();
            _wgcLastError = "目标窗口无效或已最小化";
            return false;
        }
        if (!EnsureWgcDeviceLocked()) return false;
        if (_wgcHwnd == hwnd && _wgcPid == pid && _wgcThread == thread &&
            _wgcClientW == client.Right - client.Left && _wgcClientH == client.Bottom - client.Top &&
            _wgcWindowW == window.Right - window.Left && _wgcWindowH == window.Bottom - window.Top &&
            _wgcSession != IntPtr.Zero && _wgcFramePool != IntPtr.Zero)
            return true;

        DisposeWgcSessionLocked();
        IntPtr interop = IntPtr.Zero;
        IntPtr poolFactory = IntPtr.Zero;
        try
        {
            interop = GetWinrtFactory("Windows.Graphics.Capture.GraphicsCaptureItem", IID_IGraphicsCaptureItemInterop);
            if (interop == IntPtr.Zero)
            {
                _wgcLastError = "系统不支持 Windows.Graphics.Capture（需 Windows 10 1903+）";
                return false;
            }
            Guid iidItem = IID_IGraphicsCaptureItem;
            int hr = ComMethod<DelWgcCreateForWindow>(interop, 3)(interop, hwnd, ref iidItem, out _wgcItem);
            if (hr < 0 || _wgcItem == IntPtr.Zero)
            {
                _wgcLastError = "WGC CreateForWindow 失败: 0x" + hr.ToString("X8");
                DisposeWgcSessionLocked();
                return false;
            }

            WgcSizeInt32 size;
            hr = ComMethod<DelWgcItemGetSize>(_wgcItem, 7)(_wgcItem, out size);
            if (hr < 0 || size.Width <= 0 || size.Height <= 0)
            {
                _wgcLastError = "WGC 目标窗口尺寸无效";
                DisposeWgcSessionLocked();
                return false;
            }

            poolFactory = GetWinrtFactory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", IID_IDirect3D11CaptureFramePoolStatics2);
            if (poolFactory == IntPtr.Zero)
            {
                _wgcLastError = "系统不支持 WGC CreateFreeThreaded（需 Windows 10 1903+）";
                DisposeWgcSessionLocked();
                return false;
            }

            hr = ComMethod<DelWgcCreateFreeThreaded>(poolFactory, 6)(
                poolFactory, _wgcWinrtDevice, WGC_PIXEL_FORMAT_B8G8R8A8_UNORM, 2, size, out _wgcFramePool);
            if (hr < 0 || _wgcFramePool == IntPtr.Zero)
            {
                _wgcLastError = "WGC CreateFreeThreaded 失败: 0x" + hr.ToString("X8");
                DisposeWgcSessionLocked();
                return false;
            }

            hr = ComMethod<DelWgcCreateSession>(_wgcFramePool, 10)(_wgcFramePool, _wgcItem, out _wgcSession);
            if (hr < 0 || _wgcSession == IntPtr.Zero)
            {
                _wgcLastError = "WGC CreateCaptureSession 失败: 0x" + hr.ToString("X8");
                DisposeWgcSessionLocked();
                return false;
            }

            // Disable cursor capture & yellow border on Win10 2004+/Win11 (best-effort)
            try
            {
                Guid iidS2 = IID_IGraphicsCaptureSession2;
                IntPtr s2;
                if (ComMethod<DelQueryInterface>(_wgcSession, 0)(_wgcSession, ref iidS2, out s2) == 0 && s2 != IntPtr.Zero)
                {
                    try { ComMethod<DelWgcPutBool>(s2, 7)(s2, 0); } catch { }
                    SafeComRelease(ref s2);
                }
                Guid iidS3 = IID_IGraphicsCaptureSession3;
                IntPtr s3;
                if (ComMethod<DelQueryInterface>(_wgcSession, 0)(_wgcSession, ref iidS3, out s3) == 0 && s3 != IntPtr.Zero)
                {
                    try { ComMethod<DelWgcPutBool>(s3, 7)(s3, 0); } catch { }
                    SafeComRelease(ref s3);
                }
            }
            catch { }

            hr = ComMethod<DelWgcStartCapture>(_wgcSession, 6)(_wgcSession);
            if (hr < 0)
            {
                _wgcLastError = "WGC StartCapture 失败: 0x" + hr.ToString("X8");
                DisposeWgcSessionLocked();
                return false;
            }

            _wgcHwnd = hwnd;
            _wgcPid = pid;
            _wgcThread = thread;
            _wgcClientW = client.Right - client.Left;
            _wgcClientH = client.Bottom - client.Top;
            _wgcWindowW = window.Right - window.Left;
            _wgcWindowH = window.Bottom - window.Top;
            _wgcSessionKey = Guid.NewGuid().ToString("N");
            _wgcSurfaceW = size.Width;
            _wgcSurfaceH = size.Height;
            _wgcHasFrame = false;
            _wgcLastError = "";
            return true;
        }
        catch (Exception ex)
        {
            _wgcLastError = "WGC 会话初始化异常: " + ex.Message;
            DisposeWgcSessionLocked();
            return false;
        }
        finally
        {
            SafeComRelease(ref poolFactory);
            SafeComRelease(ref interop);
        }
    }

    private static bool WgcFailure(string why)
    {
        _wgcLastError = why;
        return false;
    }

    private static bool WgcFrameExpired(long ticks)
    {
        return System.Diagnostics.Stopwatch.GetTimestamp() * 1000.0 / System.Diagnostics.Stopwatch.Frequency - ticks / 10000.0 > 1000;
    }

    private static bool PumpWgcFrameLocked(out bool expired)
    {
        IntPtr latestFrame = IntPtr.Zero;
        long captureTicks = 0;
        // Normal warm polls remain non-blocking. After a pause the pool may be packed
        // with old frames. Close them before waiting (max 12 x 8 ms) to unblock delivery.
        expired = _wgcHasFrame && WgcFrameExpired(_wgcTime);
        int maxWaitAttempts = !_wgcHasFrame ? 25 : expired ? 13 : 1;
        for (int attempt = 0; attempt < maxWaitAttempts; attempt++)
        {
            for (int drain = 0; drain < 4; drain++)
            {
                IntPtr next = IntPtr.Zero;
                int hr = ComMethod<DelWgcTryGetNextFrame>(_wgcFramePool, 7)(_wgcFramePool, out next);
                if (hr < 0)
                {
                    SafeCloseAndRelease(ref next);
                    SafeCloseAndRelease(ref latestFrame);
                    return WgcFailure("WGC frame pool 0x" + hr.ToString("X8"));
                }
                if (next == IntPtr.Zero) break;
                SafeCloseAndRelease(ref latestFrame);
                latestFrame = next;
            }
            if (latestFrame != IntPtr.Zero)
            {
                int clockHr = ComMethod<DelWgcFrameGetSystemRelativeTime>(latestFrame, 7)(latestFrame, out captureTicks);
                if (clockHr < 0 || captureTicks <= 0 || captureTicks < _wgcTime)
                {
                    SafeCloseAndRelease(ref latestFrame);
                    expired = false;
                    return WgcFailure("WGC 源帧时钟无效");
                }
                expired = WgcFrameExpired(captureTicks);
                if (!expired) break;
                SafeCloseAndRelease(ref latestFrame);
            }
            if (attempt + 1 < maxWaitAttempts) Thread.Sleep(8);
        }

        if (latestFrame == IntPtr.Zero)
        {
            if (expired) return WgcFailure("WGC 源帧已过期");
            if (!_wgcHasFrame || _wgcStaging == IntPtr.Zero) return WgcFailure("WGC 未收到第一帧");
            return true;
        }

        IntPtr surface = IntPtr.Zero;
        IntPtr access = IntPtr.Zero;
        IntPtr tex = IntPtr.Zero;
        try
        {
            WgcSizeInt32 contentSize;
            int hr = ComMethod<DelWgcFrameGetContentSize>(latestFrame, 8)(latestFrame, out contentSize);
            if (hr < 0 || contentSize.Width != _wgcSurfaceW || contentSize.Height != _wgcSurfaceH)
                return WgcFailure("WGC 内容尺寸变化，必须重建会话");
            if (_wgcHasFrame && captureTicks == _wgcTime) return true;

            hr = ComMethod<DelWgcFrameGetSurface>(latestFrame, 6)(latestFrame, out surface);
            if (hr < 0 || surface == IntPtr.Zero) return WgcFailure("WGC 图面不可用");

            Guid iidAccess = IID_IDirect3DDxgiInterfaceAccess;
            hr = ComMethod<DelQueryInterface>(surface, 0)(surface, ref iidAccess, out access);
            if (hr < 0 || access == IntPtr.Zero) return WgcFailure("WGC DXGI 接口不可用");

            Guid iidTex = IID_ID3D11Texture2D;
            hr = ComMethod<DelWgcGetInterface>(access, 3)(access, ref iidTex, out tex);
            if (hr < 0 || tex == IntPtr.Zero) return WgcFailure("WGC 纹理不可用");

            D3D11_TEXTURE2D_DESC desc;
            ComMethod<DelTexGetDesc>(tex, 10)(tex, out desc);

            if (_wgcSurfaceW != (int)desc.Width || _wgcSurfaceH != (int)desc.Height ||
                (long)_wgcSurfaceW * _wgcSurfaceH * 4 > MaxCaptureBudgetBytes)
                return WgcFailure("WGC 纹理尺寸变化或超出预算");
            if (_wgcStaging == IntPtr.Zero)
            {
                SafeComRelease(ref _wgcStaging);
                var stDesc = new D3D11_TEXTURE2D_DESC
                {
                    Width = desc.Width,
                    Height = desc.Height,
                    MipLevels = 1,
                    ArraySize = 1,
                    Format = desc.Format != 0 ? desc.Format : DXGI_FORMAT_B8G8R8A8_UNORM,
                    SampleCount = 1,
                    SampleQuality = 0,
                    Usage = D3D11_USAGE_STAGING,
                    BindFlags = 0,
                    CPUAccessFlags = D3D11_CPU_ACCESS_READ,
                    MiscFlags = 0,
                };
                hr = ComMethod<DelCreateTexture2D>(_wgcD3dDevice, 5)(_wgcD3dDevice, ref stDesc, IntPtr.Zero, out _wgcStaging);
                if (hr < 0 || _wgcStaging == IntPtr.Zero) return WgcFailure("WGC 暂存纹理不可用");
                _wgcSurfaceW = (int)desc.Width;
                _wgcSurfaceH = (int)desc.Height;
            }

            ComMethod<DelCtxCopyResource>(_wgcD3dContext, 47)(_wgcD3dContext, _wgcStaging, tex);
            _wgcTime = captureTicks;
            _wgcSeq++;
            _wgcHasFrame = true;
            return true;
        }
        finally
        {
            SafeComRelease(ref tex);
            SafeComRelease(ref access);
            SafeComRelease(ref surface);
            SafeCloseAndRelease(ref latestFrame);
        }
    }

    private static void ComputeWgcClientOffset(IntPtr hwnd, int texW, int texH, out int ox, out int oy, out int cw, out int ch)
    {
        ox = 0; oy = 0; cw = texW; ch = texH;
        RECT ext;
        if (DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out ext, Marshal.SizeOf(typeof(RECT))) != 0)
        {
            if (!GetWindowRect(hwnd, out ext)) return;
        }
        var pt = new POINT { X = 0, Y = 0 };
        RECT cr;
        if (!ClientToScreen(hwnd, ref pt) || !GetClientRect(hwnd, out cr)) return;
        ox = Math.Max(0, pt.X - ext.Left);
        oy = Math.Max(0, pt.Y - ext.Top);
        int rawW = Math.Max(1, cr.Right - cr.Left);
        int rawH = Math.Max(1, cr.Bottom - cr.Top);
        cw = Math.Max(1, Math.Min(rawW, texW - ox));
        ch = Math.Max(1, Math.Min(rawH, texH - oy));
    }

    private static ImageData CaptureWgcRegionData(IntPtr hwnd, int clientX, int clientY, int w, int h, CaptureSource source, bool clientOnly = true)
    {
        if (hwnd == IntPtr.Zero || w <= 0 || h <= 0) return null;
        lock (WgcLock)
        {
            if (!EnsureWgcSessionLocked(hwnd)) return null;
            long previous = _wgcSeq;
            bool expired;
            if (!PumpWgcFrameLocked(out expired) || _wgcStaging == IntPtr.Zero)
            {
                uint originalPid = _wgcPid, originalThread = _wgcThread;
                DisposeWgcSessionLocked();
                if (!expired) return null;
                // A static or stalled pool may never submit again. Rebuild once only.
                previous = 0;
                if (!EnsureWgcSessionLocked(hwnd) || originalPid != _wgcPid || originalThread != _wgcThread ||
                    !PumpWgcFrameLocked(out expired) || _wgcStaging == IntPtr.Zero)
                {
                    DisposeWgcSessionLocked();
                    throw new Exception("WGC 源帧已过期，重建会话后仍无有效新帧：" + _wgcLastError);
                }
            }
            uint pid;
            RECT client;
            if (IsIconic(hwnd) || GetWindowPid(hwnd, out pid) != _wgcThread || pid != _wgcPid ||
                !GetClientRect(hwnd, out client) || _wgcClientW != client.Right - client.Left || _wgcClientH != client.Bottom - client.Top)
            {
                DisposeWgcSessionLocked();
                throw new Exception("WGC 采集中目标发生变化");
            }
            // A closed or stalled pool must never lend a retained texture to new actions indefinitely.
            if (WgcFrameExpired(_wgcTime))
            {
                DisposeWgcSessionLocked();
                throw new Exception("WGC 源帧已过期，已丢弃会话");
            }

            int baseX = 0, baseY = 0, boundW = _wgcSurfaceW, boundH = _wgcSurfaceH;
            if (clientOnly)
            {
                ComputeWgcClientOffset(hwnd, _wgcSurfaceW, _wgcSurfaceH, out baseX, out baseY, out boundW, out boundH);
            }

            int sx = Math.Max(0, baseX + clientX);
            int sy = Math.Max(0, baseY + clientY);
            int copyW = Math.Min(w, _wgcSurfaceW - sx);
            int copyH = Math.Min(h, _wgcSurfaceH - sy);
            if (copyW <= 0 || copyH <= 0 || (clientOnly && (copyW != w || copyH != h)))
            {
                DisposeWgcSessionLocked();
                throw new Exception("WGC 客户区与纹理不匹配");
            }

            D3D11_MAPPED_SUBRESOURCE mapped;
            int mhr = ComMethod<DelCtxMap>(_wgcD3dContext, 14)(_wgcD3dContext, _wgcStaging, 0, D3D11_MAP_READ, 0, out mapped);
            if (mhr < 0 || mapped.pData == IntPtr.Zero)
            {
                _wgcLastError = "WGC 映射纹理失败";
                DisposeWgcSessionLocked();
                return null;
            }
            try
            {
                // Test the entire client, never a single dark ROI. No full managed readback for this check.
                long start = mapped.pData.ToInt64() + (long)baseY * mapped.RowPitch + (long)baseX * 4;
                if (IsBlankBgra(start, (int)mapped.RowPitch, boundW, boundH))
                    throw new Exception("WGC 检测到黑帧，未采纳当前画面");
                source.Effective = "wgc";
                if (_wgcSoftware) source.Reason = "WGC 硬件初始化失败，使用 WARP 软件设备";
                source.Session = _wgcSessionKey;
                source.Seq = _wgcSeq;
                source.RelativeTime = _wgcTime;
                source.Cold = previous == 0;
                source.Reused = previous == _wgcSeq;

                // Only the synchronous scan/bitmap path borrows this scratch area.
                int byteCount = checked(copyW * copyH * 4);
                if (_wgcReuseBuf == null || _wgcReuseBuf.Length < byteCount)
                    _wgcReuseBuf = new byte[byteCount];
                byte[] dst = _wgcReuseBuf;
                int rowBytes = copyW * 4;
                long srcBase = mapped.pData.ToInt64() + (long)sy * mapped.RowPitch + (long)sx * 4L;
                for (int y = 0; y < copyH; y++)
                {
                    Marshal.Copy(new IntPtr(srcBase + (long)y * mapped.RowPitch), dst, y * rowBytes, rowBytes);
                }
                return new ImageData { W = copyW, H = copyH, Bgra = dst };
            }
            finally
            {
                ComMethod<DelCtxUnmap>(_wgcD3dContext, 15)(_wgcD3dContext, _wgcStaging, 0);
            }
        }
    }

    private static Bitmap CaptureWgcBitmap(IntPtr hwnd, bool clientOnly, CaptureSource source)
    {
        var info = WindowInfoOf(hwnd);
        if (info == null) return null;
        int w = Convert.ToInt32(clientOnly ? info["client_width"] : info["width"]);
        int h = Convert.ToInt32(clientOnly ? info["client_height"] : info["height"]);
        if (w <= 0 || h <= 0) return null;
        var data = CaptureWgcRegionData(hwnd, 0, 0, w, h, source, clientOnly);
        if (data == null || data.W <= 0 || data.H <= 0) return null;
        return WgcBitmapFromScratch(data);
    }

    private static Bitmap WgcBitmapFromScratch(ImageData data)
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
        return bmp;
    }

    private static Dictionary<string, object> WgcStatusRpc()
    {
        lock (WgcLock)
        {
            bool supported = false;
            IntPtr f1 = IntPtr.Zero, f2 = IntPtr.Zero;
            try
            {
                if (!_wgcRoInitialized) { try { RoInitialize(1); } catch { } _wgcRoInitialized = true; }
                f1 = GetWinrtFactory("Windows.Graphics.Capture.GraphicsCaptureItem", IID_IGraphicsCaptureItemInterop);
                f2 = GetWinrtFactory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", IID_IDirect3D11CaptureFramePoolStatics2);
                supported = (f1 != IntPtr.Zero && f2 != IntPtr.Zero);
            }
            finally
            {
                SafeComRelease(ref f2);
                SafeComRelease(ref f1);
            }
            return Ok(
                "ok", true,
                "supported", supported,
                "active", _wgcSession != IntPtr.Zero,
                "hwnd", _wgcHwnd.ToInt64(),
                "surfaceWidth", _wgcSurfaceW,
                "surfaceHeight", _wgcSurfaceH,
                "lastError", _wgcLastError
            );
        }
    }
}
