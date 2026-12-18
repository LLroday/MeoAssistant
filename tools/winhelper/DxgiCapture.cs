using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

internal static partial class Program
{
    /* ───────────────── Native DXGI Desktop Duplication Capture (GAP-46) ───────────────── */
    // Pure COM vtable interop (d3d11.dll + dxgi.dll) — zero external dependencies, .NET 4.x compatible.
    // Eliminates the ~18-22ms Windows DWM GDI BitBlt stall, enabling 1-4ms (100Hz+) ROI screen capture.
    // Automatically falls back to fast DIBSection BitBlt if DXGI is unavailable (e.g. RDP/Child Session).

    private const int D3D_DRIVER_TYPE_HARDWARE = 1;
    private const uint D3D11_SDK_VERSION = 7;
    private const uint D3D11_USAGE_STAGING = 3;
    private const uint D3D11_CPU_ACCESS_READ = 0x20000;
    private const uint D3D11_MAP_READ = 1;
    private const uint DXGI_FORMAT_B8G8R8A8_UNORM = 87;
    private const int DXGI_ERROR_WAIT_TIMEOUT = unchecked((int)0x887A0027);
    private const int DXGI_ERROR_ACCESS_LOST = unchecked((int)0x887A0026);

    private static readonly Guid IID_IDXGIDevice = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
    private static readonly Guid IID_IDXGIOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid IID_ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(
        IntPtr pAdapter,
        int driverType,
        IntPtr software,
        uint flags,
        IntPtr pFeatureLevels,
        uint featureLevels,
        uint sdkVersion,
        out IntPtr ppDevice,
        out int pFeatureLevel,
        out IntPtr ppImmediateContext);

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC
    {
        public uint Width;
        public uint Height;
        public uint MipLevels;
        public uint ArraySize;
        public uint Format;
        public uint SampleCount;
        public uint SampleQuality;
        public uint Usage;
        public uint BindFlags;
        public uint CPUAccessFlags;
        public uint MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE
    {
        public IntPtr pData;
        public uint RowPitch;
        public uint DepthPitch;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_FRAME_INFO
    {
        public long LastPresentTime;
        public long LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectsCoalesced;
        public int ProtectedContentMaskedOut;
        public int PointerPosX;
        public int PointerPosY;
        public int PointerVisible;
        public uint TotalMetadataBufferSize;
        public uint PointerShapeBufferSize;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelQueryInterface(IntPtr self, ref Guid riid, out IntPtr ppv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate uint DelRelease(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelGetAdapter(IntPtr self, out IntPtr ppAdapter);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelEnumOutputs(IntPtr self, uint output, out IntPtr ppOutput);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelDuplicateOutput(IntPtr self, IntPtr pDevice, out IntPtr ppOutputDuplication);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelAcquireNextFrame(IntPtr self, uint timeoutInMs, out DXGI_OUTDUPL_FRAME_INFO pFrameInfo, out IntPtr ppDesktopResource);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelReleaseFrame(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DelTexGetDesc(IntPtr self, out D3D11_TEXTURE2D_DESC pDesc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelCreateTexture2D(IntPtr self, ref D3D11_TEXTURE2D_DESC pDesc, IntPtr pInitialData, out IntPtr ppTexture2D);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DelCtxMap(IntPtr self, IntPtr pResource, uint subresource, uint mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE pMapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DelCtxUnmap(IntPtr self, IntPtr pResource, uint subresource);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DelCtxCopyResource(IntPtr self, IntPtr pDstResource, IntPtr pSrcResource);

    private static T ComMethod<T>(IntPtr comPtr, int vtableIndex) where T : class
    {
        IntPtr vtable = Marshal.ReadIntPtr(comPtr);
        IntPtr fnPtr = Marshal.ReadIntPtr(vtable, vtableIndex * IntPtr.Size);
        return Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(T)) as T;
    }

    private static void SafeComRelease(ref IntPtr ptr)
    {
        if (ptr != IntPtr.Zero)
        {
            try { ComMethod<DelRelease>(ptr, 2)(ptr); } catch { }
            ptr = IntPtr.Zero;
        }
    }

    private static readonly object DxgiLock = new object();
    private static IntPtr _dxgiDevice = IntPtr.Zero;
    private static IntPtr _dxgiContext = IntPtr.Zero;
    private static IntPtr _dxgiDupl = IntPtr.Zero;
    private static IntPtr _dxgiStaging = IntPtr.Zero;
    private static int _dxgiDesktopW = 0;
    private static int _dxgiDesktopH = 0;
    private static bool _dxgiHasFrame = false;
    private static long _dxgiBackoffUntilMs = 0;
    private static byte[] _dxgiReuseBuf = null;

    private static void DisposeDxgiLocked()
    {
        SafeComRelease(ref _dxgiStaging);
        SafeComRelease(ref _dxgiDupl);
        SafeComRelease(ref _dxgiContext);
        SafeComRelease(ref _dxgiDevice);
        _dxgiDesktopW = 0;
        _dxgiDesktopH = 0;
        _dxgiHasFrame = false;
    }

    private static bool ReleaseIdleDxgi()
    {
        lock (DxgiLock)
        {
            bool wasActive = (_dxgiDevice != IntPtr.Zero || _dxgiStaging != IntPtr.Zero || _dxgiReuseBuf != null);
            DisposeDxgiLocked();
            _dxgiReuseBuf = null;
            return wasActive;
        }
    }

    private static bool EnsureDxgiLocked()
    {
        if (_dxgiDupl != IntPtr.Zero && _dxgiDevice != IntPtr.Zero && _dxgiContext != IntPtr.Zero)
            return true;
        if (Environment.TickCount < _dxgiBackoffUntilMs)
            return false;

        DisposeDxgiLocked();
        IntPtr dxgiDev = IntPtr.Zero;
        IntPtr adapter = IntPtr.Zero;
        IntPtr output = IntPtr.Zero;
        IntPtr output1 = IntPtr.Zero;
        try
        {
            int featureLevel;
            int hr = D3D11CreateDevice(
                IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, 0,
                IntPtr.Zero, 0, D3D11_SDK_VERSION,
                out _dxgiDevice, out featureLevel, out _dxgiContext);
            if (hr < 0 || _dxgiDevice == IntPtr.Zero || _dxgiContext == IntPtr.Zero)
            {
                DisposeDxgiLocked();
                _dxgiBackoffUntilMs = Environment.TickCount + 10000;
                return false;
            }

            Guid iidDev = IID_IDXGIDevice;
            hr = ComMethod<DelQueryInterface>(_dxgiDevice, 0)(_dxgiDevice, ref iidDev, out dxgiDev);
            if (hr < 0 || dxgiDev == IntPtr.Zero) throw new Exception("QI IDXGIDevice failed");

            hr = ComMethod<DelGetAdapter>(dxgiDev, 7)(dxgiDev, out adapter);
            if (hr < 0 || adapter == IntPtr.Zero) throw new Exception("GetAdapter failed");

            hr = ComMethod<DelEnumOutputs>(adapter, 7)(adapter, 0, out output);
            if (hr < 0 || output == IntPtr.Zero) throw new Exception("EnumOutputs failed");

            Guid iidOut1 = IID_IDXGIOutput1;
            hr = ComMethod<DelQueryInterface>(output, 0)(output, ref iidOut1, out output1);
            if (hr < 0 || output1 == IntPtr.Zero) throw new Exception("QI IDXGIOutput1 failed");

            hr = ComMethod<DelDuplicateOutput>(output1, 22)(output1, _dxgiDevice, out _dxgiDupl);
            if (hr < 0 || _dxgiDupl == IntPtr.Zero)
            {
                DisposeDxgiLocked();
                _dxgiBackoffUntilMs = Environment.TickCount + 10000;
                return false;
            }
            return true;
        }
        catch
        {
            DisposeDxgiLocked();
            _dxgiBackoffUntilMs = Environment.TickCount + 10000;
            return false;
        }
        finally
        {
            SafeComRelease(ref output1);
            SafeComRelease(ref output);
            SafeComRelease(ref adapter);
            SafeComRelease(ref dxgiDev);
        }
    }

    private static ImageData CaptureDxgiRegionData(int screenX, int screenY, int w, int h, bool copyToNewBuffer)
    {
        if (w <= 0 || h <= 0) return null;
        // DXGI output 0 covers primary display [0..primaryW, 0..primaryH]; fall back if out of bounds
        int primaryW = GetSystemMetrics(0);
        int primaryH = GetSystemMetrics(1);
        if (screenX < 0 || screenY < 0 || screenX + w > primaryW || screenY + h > primaryH)
            return null;

        lock (DxgiLock)
        {
            if (!EnsureDxgiLocked()) return null;

            IntPtr desktopRes = IntPtr.Zero;
            IntPtr desktopTex = IntPtr.Zero;
            bool frameAcquired = false;
            try
            {
                DXGI_OUTDUPL_FRAME_INFO fi;
                // Wait up to 35ms on the very first frame to populate staging texture, then 0ms non-blocking!
                uint waitMs = _dxgiHasFrame ? 0u : 35u;
                int hr = ComMethod<DelAcquireNextFrame>(_dxgiDupl, 8)(_dxgiDupl, waitMs, out fi, out desktopRes);

                if (hr == DXGI_ERROR_ACCESS_LOST)
                {
                    DisposeDxgiLocked();
                    return null;
                }

                if (hr == 0 && desktopRes != IntPtr.Zero)
                {
                    frameAcquired = true;
                    Guid iidTex = IID_ID3D11Texture2D;
                    int qhr = ComMethod<DelQueryInterface>(desktopRes, 0)(desktopRes, ref iidTex, out desktopTex);
                    if (qhr < 0 || desktopTex == IntPtr.Zero) return null;

                    D3D11_TEXTURE2D_DESC desc;
                    ComMethod<DelTexGetDesc>(desktopTex, 10)(desktopTex, out desc);

                    if (_dxgiStaging == IntPtr.Zero || _dxgiDesktopW != (int)desc.Width || _dxgiDesktopH != (int)desc.Height)
                    {
                        SafeComRelease(ref _dxgiStaging);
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
                        int chr = ComMethod<DelCreateTexture2D>(_dxgiDevice, 5)(_dxgiDevice, ref stDesc, IntPtr.Zero, out _dxgiStaging);
                        if (chr < 0 || _dxgiStaging == IntPtr.Zero) return null;
                        _dxgiDesktopW = (int)desc.Width;
                        _dxgiDesktopH = (int)desc.Height;
                    }

                    ComMethod<DelCtxCopyResource>(_dxgiContext, 47)(_dxgiContext, _dxgiStaging, desktopTex);
                    _dxgiHasFrame = true;
                }
                else if (hr != DXGI_ERROR_WAIT_TIMEOUT)
                {
                    DisposeDxgiLocked();
                    return null;
                }

                if (!_dxgiHasFrame || _dxgiStaging == IntPtr.Zero) return null;
                if (screenX + w > _dxgiDesktopW || screenY + h > _dxgiDesktopH) return null;

                D3D11_MAPPED_SUBRESOURCE mapped;
                int mhr = ComMethod<DelCtxMap>(_dxgiContext, 14)(_dxgiContext, _dxgiStaging, 0, D3D11_MAP_READ, 0, out mapped);
                if (mhr < 0 || mapped.pData == IntPtr.Zero) return null;

                try
                {
                    int byteCount = w * h * 4;
                    byte[] dst;
                    if (copyToNewBuffer)
                    {
                        dst = new byte[byteCount];
                    }
                    else
                    {
                        if (_dxgiReuseBuf == null || _dxgiReuseBuf.Length < byteCount)
                            _dxgiReuseBuf = new byte[byteCount];
                        dst = _dxgiReuseBuf;
                    }

                    int dstStride = w * 4;
                    int srcPitch = (int)mapped.RowPitch;
                    long basePtr = mapped.pData.ToInt64() + (long)screenY * srcPitch + (long)screenX * 4;
                    for (int y = 0; y < h; y++)
                    {
                        Marshal.Copy(new IntPtr(basePtr + (long)y * srcPitch), dst, y * dstStride, dstStride);
                    }
                    return new ImageData { W = w, H = h, Bgra = dst };
                }
                finally
                {
                    ComMethod<DelCtxUnmap>(_dxgiContext, 15)(_dxgiContext, _dxgiStaging, 0);
                }
            }
            catch
            {
                DisposeDxgiLocked();
                return null;
            }
            finally
            {
                SafeComRelease(ref desktopTex);
                SafeComRelease(ref desktopRes);
                if (frameAcquired && _dxgiDupl != IntPtr.Zero)
                {
                    try { ComMethod<DelReleaseFrame>(_dxgiDupl, 14)(_dxgiDupl); } catch { }
                }
            }
        }
    }

    private static Bitmap CaptureDxgiBitmap(int screenX, int screenY, int w, int h)
    {
        var data = CaptureDxgiRegionData(screenX, screenY, w, h, false);
        if (data == null) return null;
        var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        var bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        try
        {
            int rowBytes = w * 4;
            long dstBase = bd.Scan0.ToInt64();
            for (int y = 0; y < h; y++)
                Marshal.Copy(data.Bgra, y * rowBytes, new IntPtr(dstBase + (long)y * bd.Stride), rowBytes);
        }
        finally { bmp.UnlockBits(bd); }
        return bmp;
    }
}
