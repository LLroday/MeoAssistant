using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static partial class Program
{
    /* ───────────────── GAP-54: Native WASAPI Loopback (Process-Specific + System Fallback) & Audio Sensors ───────────────── */

    private static readonly Guid CLSID_MMDeviceEnumerator = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
    private static readonly Guid IID_IMMDeviceEnumerator = new Guid("A95664D2-9614-4F35-A746-DE8DB63617E6");
    private static readonly Guid IID_IAudioClient = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid IID_IAudioCaptureClient = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
    private static readonly Guid KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = new Guid("00000003-0000-0010-8000-00aa00389b71");
    private static readonly Guid KSDATAFORMAT_SUBTYPE_PCM = new Guid("00000001-0000-0010-8000-00aa00389b71");

    private const uint AUDCLNT_SHAREMODE_SHARED = 0;
    private const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    private const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    private const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    private const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
    private const string VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK = "VAD\\Process_Loopback";

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    private struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
    {
        public uint TargetProcessId;
        public uint ProcessLoopbackMode; // 0 = INCLUDE_TARGET_PROCESS_TREE
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public uint ActivationType; // 1 = PROCESS_LOOPBACK
        public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PROPVARIANT_BLOB
    {
        [FieldOffset(0)] public ushort vt; // VT_BLOB = 65
        [FieldOffset(8)] public uint cbSize;
        [FieldOffset(16)] public IntPtr pBlobData;
    }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient
    {
        int Initialize(uint ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
        int GetBufferSize(out uint pNumBufferFrames);
        int GetStreamLatency(out long phnsLatency);
        int GetCurrentPadding(out uint pNumPaddingFrames);
        int IsFormatSupported(uint ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
        int GetMixFormat(out IntPtr ppDeviceFormat);
        int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        int Start();
        int Stop();
        int Reset();
        int SetEventHandle(IntPtr eventHandle);
        int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioCaptureClient
    {
        int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        int ReleaseBuffer(uint NumFramesRead);
        int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IActivateAudioInterfaceAsyncOperation
    {
        int GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IActivateAudioInterfaceCompletionHandler
    {
        int ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    [ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAgileObject
    {
    }

    [DllImport("mmdevapi.dll", ExactSpelling = true, PreserveSig = true)]
    private static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        [In] ref Guid riid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    [DllImport("ole32.dll")]
    private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);

    [DllImport("ole32.dll")]
    private static extern void CoUninitialize();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [ComVisible(true)]
    private sealed class AudioActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
        public int ResultHr = -1;
        public object InterfaceObj = null;

        public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
        {
            try
            {
                int hr;
                object obj;
                int getHr = op.GetActivateResult(out hr, out obj);
                ResultHr = (getHr == 0) ? hr : getHr;
                InterfaceObj = obj;
            }
            catch (Exception)
            {
                ResultHr = -1;
            }
            finally
            {
                Done.Set();
            }
            return 0;
        }
    }

    private sealed class AudioSlotEma
    {
        public double Baseline;
        public int Frames;
    }

    private sealed class AudioTemplateEntry
    {
        public string Key;
        public int SampleRate;
        public int FrameCount;
        public double[] FeatureVec; // flattened L2-normalized log-band envelope
    }

    private static readonly object AudioLock = new object();
    private static Thread _audioThread = null;
    private static volatile bool _audioRunning = false;
    private static volatile bool _audioStopReq = false;
    private static string _audioMode = "";
    private static uint _audioPid = 0;
    private static int _audioSampleRate = 16000;
    private static float[] _audioRing = null;
    private static int _audioRingPos = 0;
    private static long _audioTotalSamples = 0;
    private static bool _audioRecordEnabled = false;
    private static List<float> _audioRecorded = null;
    private static double _audioLastRms = 0.0;
    private static string _audioLastError = "";

    private static readonly Dictionary<string, AudioSlotEma> AudioRmsSlots = new Dictionary<string, AudioSlotEma>(StringComparer.OrdinalIgnoreCase);
    private static readonly Dictionary<string, AudioSlotEma> AudioBandSlots = new Dictionary<string, AudioSlotEma>(StringComparer.OrdinalIgnoreCase);
    private static readonly Dictionary<string, AudioTemplateEntry> AudioTemplates = new Dictionary<string, AudioTemplateEntry>(StringComparer.OrdinalIgnoreCase);

    private static readonly double[] AudioAnalysisBandsHz = new double[] { 60, 250, 500, 1000, 2000, 4000, 6000, 10000, 16000 };

    private static IAudioClient TryActivateProcessLoopback(uint pid, out int outSr)
    {
        outSr = 16000;
        if (pid == 0) return null;
        IntPtr paramsPtr = IntPtr.Zero;
        IntPtr pvPtr = IntPtr.Zero;
        try
        {
            var actParams = new AUDIOCLIENT_ACTIVATION_PARAMS
            {
                ActivationType = 1, // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
                ProcessLoopbackParams = new AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
                {
                    TargetProcessId = pid,
                    ProcessLoopbackMode = 0 // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                }
            };
            int paramSize = Marshal.SizeOf(typeof(AUDIOCLIENT_ACTIVATION_PARAMS));
            paramsPtr = Marshal.AllocHGlobal(paramSize);
            Marshal.StructureToPtr(actParams, paramsPtr, false);

            var pv = new PROPVARIANT_BLOB
            {
                vt = 65, // VT_BLOB
                cbSize = (uint)paramSize,
                pBlobData = paramsPtr
            };
            pvPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(PROPVARIANT_BLOB)));
            Marshal.StructureToPtr(pv, pvPtr, false);

            var handler = new AudioActivationHandler();
            Guid iid = IID_IAudioClient;
            IActivateAudioInterfaceAsyncOperation op;
            int hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, ref iid, pvPtr, handler, out op);
            if (hr != 0) return null;
            if (!handler.Done.Wait(2500)) return null;
            if (handler.ResultHr != 0 || handler.InterfaceObj == null) return null;

            var client = handler.InterfaceObj as IAudioClient;
            if (client == null) return null;

            // Request clean 16kHz 16-bit mono PCM via WASAPI auto-convert
            var wf = new WAVEFORMATEX
            {
                wFormatTag = 1, // WAVE_FORMAT_PCM
                nChannels = 1,
                nSamplesPerSec = 16000,
                wBitsPerSample = 16,
                nBlockAlign = 2,
                nAvgBytesPerSec = 32000,
                cbSize = 0
            };
            IntPtr wfPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WAVEFORMATEX)));
            try
            {
                Marshal.StructureToPtr(wf, wfPtr, false);
                uint flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
                int initHr = client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2000000, 0, wfPtr, IntPtr.Zero);
                if (initHr != 0)
                {
                    Marshal.ReleaseComObject(client);
                    return null;
                }
                outSr = 16000;
                return client;
            }
            finally
            {
                Marshal.FreeHGlobal(wfPtr);
            }
        }
        catch
        {
            return null;
        }
        finally
        {
            if (pvPtr != IntPtr.Zero) Marshal.FreeHGlobal(pvPtr);
            if (paramsPtr != IntPtr.Zero) Marshal.FreeHGlobal(paramsPtr);
        }
    }

    private static IAudioClient TryActivateSystemLoopback(out int outSr, out int outChannels, out bool outIsFloat, out int outBits)
    {
        outSr = 48000;
        outChannels = 2;
        outIsFloat = true;
        outBits = 32;
        try
        {
            Type enumType = Type.GetTypeFromCLSID(CLSID_MMDeviceEnumerator);
            if (enumType == null) return null;
            var enumerator = Activator.CreateInstance(enumType) as IMMDeviceEnumerator;
            if (enumerator == null) return null;
            IMMDevice dev;
            if (enumerator.GetDefaultAudioEndpoint(0 /* eRender */, 0 /* eConsole */, out dev) != 0 || dev == null)
            {
                Marshal.ReleaseComObject(enumerator);
                return null;
            }
            Guid iid = IID_IAudioClient;
            object clientObj;
            int hr = dev.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out clientObj);
            Marshal.ReleaseComObject(dev);
            Marshal.ReleaseComObject(enumerator);
            if (hr != 0 || clientObj == null) return null;

            var client = clientObj as IAudioClient;
            if (client == null) return null;

            IntPtr fmtPtr;
            if (client.GetMixFormat(out fmtPtr) != 0 || fmtPtr == IntPtr.Zero)
            {
                Marshal.ReleaseComObject(client);
                return null;
            }
            try
            {
                var wf = (WAVEFORMATEX)Marshal.PtrToStructure(fmtPtr, typeof(WAVEFORMATEX));
                outSr = (int)Math.Max(8000, wf.nSamplesPerSec);
                outChannels = Math.Max(1, (int)wf.nChannels);
                outBits = wf.wBitsPerSample;
                outIsFloat = (wf.wFormatTag == 3);
                if (wf.wFormatTag == 0xFFFE && wf.cbSize >= 22)
                {
                    byte[] subBytes = new byte[16];
                    Marshal.Copy(new IntPtr(fmtPtr.ToInt64() + Marshal.SizeOf(typeof(WAVEFORMATEX)) + 6), subBytes, 0, 16);
                    var sub = new Guid(subBytes);
                    outIsFloat = (sub == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT);
                }
                int initHr = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 2000000, 0, fmtPtr, IntPtr.Zero);
                if (initHr != 0)
                {
                    Marshal.ReleaseComObject(client);
                    return null;
                }
                return client;
            }
            finally
            {
                Marshal.FreeCoTaskMem(fmtPtr);
            }
        }
        catch
        {
            return null;
        }
    }

    private static void AudioLoopThread(uint targetPid, string reqMode, bool recordBuffer, ManualResetEventSlim readyEv)
    {
        CoInitializeEx(IntPtr.Zero, 0 /* COINIT_MULTITHREADED */);
        IAudioClient client = null;
        IAudioCaptureClient capClient = null;
        try
        {
            int sr = 16000;
            int channels = 1;
            bool isFloat = false;
            int bits = 16;
            string actualMode = "";

            if ((reqMode == "auto" || reqMode == "process") && targetPid > 0)
            {
                client = TryActivateProcessLoopback(targetPid, out sr);
                if (client != null)
                {
                    actualMode = "process_loopback";
                    channels = 1;
                    isFloat = false;
                    bits = 16;
                }
            }
            if (client == null && reqMode != "process")
            {
                client = TryActivateSystemLoopback(out sr, out channels, out isFloat, out bits);
                if (client != null)
                {
                    actualMode = "system_loopback";
                }
            }
            if (client == null)
            {
                lock (AudioLock)
                {
                    _audioLastError = "无法初始化 WASAPI 音频回环设备";
                    _audioRunning = false;
                }
                readyEv.Set();
                return;
            }

            Guid capIid = IID_IAudioCaptureClient;
            object capObj;
            if (client.GetService(ref capIid, out capObj) != 0 || capObj == null)
            {
                lock (AudioLock)
                {
                    _audioLastError = "无法获取 IAudioCaptureClient";
                    _audioRunning = false;
                }
                readyEv.Set();
                return;
            }
            capClient = capObj as IAudioCaptureClient;

            lock (AudioLock)
            {
                _audioMode = actualMode;
                _audioPid = targetPid;
                _audioSampleRate = sr;
                _audioRing = new float[sr * 10]; // 10-second rolling ring buffer
                _audioRingPos = 0;
                _audioTotalSamples = 0;
                _audioRecordEnabled = recordBuffer;
                _audioRecorded = recordBuffer ? new List<float>(sr * 30) : null;
                _audioLastRms = 0.0;
                _audioLastError = "";
                _audioRunning = true;
            }

            client.Start();
            readyEv.Set();

            int bytesPerSample = Math.Max(1, bits / 8);
            int frameBytes = channels * bytesPerSample;
            byte[] rawBuf = new byte[65536];

            while (!_audioStopReq)
            {
                uint packetLen;
                if (capClient.GetNextPacketSize(out packetLen) != 0) break;
                if (packetLen == 0)
                {
                    Thread.Sleep(6);
                    continue;
                }
                while (packetLen > 0 && !_audioStopReq)
                {
                    IntPtr dataPtr;
                    uint numFrames;
                    uint flags;
                    ulong devPos, qpcPos;
                    if (capClient.GetBuffer(out dataPtr, out numFrames, out flags, out devPos, out qpcPos) != 0) break;
                    try
                    {
                        int n = (int)numFrames;
                        if (n > 0)
                        {
                            bool silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                            float[] mono = new float[n];
                            double sumSq = 0.0;
                            if (!silent && dataPtr != IntPtr.Zero)
                            {
                                int needBytes = n * frameBytes;
                                if (rawBuf.Length < needBytes) rawBuf = new byte[needBytes];
                                Marshal.Copy(dataPtr, rawBuf, 0, needBytes);
                                for (int i = 0; i < n; i++)
                                {
                                    double acc = 0.0;
                                    int baseOff = i * frameBytes;
                                    for (int c = 0; c < channels; c++)
                                    {
                                        int off = baseOff + c * bytesPerSample;
                                        if (isFloat && bits == 32)
                                        {
                                            acc += BitConverter.ToSingle(rawBuf, off);
                                        }
                                        else if (bits == 16)
                                        {
                                            acc += BitConverter.ToInt16(rawBuf, off) / 32768.0;
                                        }
                                        else if (bits == 32)
                                        {
                                            acc += BitConverter.ToInt32(rawBuf, off) / 2147483648.0;
                                        }
                                    }
                                    float v = (float)(acc / channels);
                                    mono[i] = v;
                                    sumSq += v * v;
                                }
                            }
                            double rms = Math.Sqrt(sumSq / n);
                            lock (AudioLock)
                            {
                                int rLen = _audioRing.Length;
                                for (int i = 0; i < n; i++)
                                {
                                    _audioRing[_audioRingPos] = mono[i];
                                    _audioRingPos++;
                                    if (_audioRingPos >= rLen) _audioRingPos = 0;
                                }
                                _audioTotalSamples += n;
                                _audioLastRms = rms;
                                if (_audioRecordEnabled && _audioRecorded != null && _audioRecorded.Count < _audioSampleRate * 240)
                                {
                                    _audioRecorded.AddRange(mono);
                                }
                            }
                        }
                    }
                    finally
                    {
                        capClient.ReleaseBuffer(numFrames);
                    }
                    if (capClient.GetNextPacketSize(out packetLen) != 0) break;
                }
            }
            try { client.Stop(); } catch { }
        }
        catch (Exception ex)
        {
            lock (AudioLock) { _audioLastError = ex.Message; }
            readyEv.Set();
        }
        finally
        {
            if (capClient != null) { try { Marshal.ReleaseComObject(capClient); } catch { } }
            if (client != null) { try { Marshal.ReleaseComObject(client); } catch { } }
            lock (AudioLock) { _audioRunning = false; }
            CoUninitialize();
        }
    }

    private static float[] SnapshotRecentAudio(int windowMs, out int sr, out int count)
    {
        lock (AudioLock)
        {
            sr = _audioSampleRate;
            count = 0;
            if (!_audioRunning || _audioRing == null || _audioTotalSamples <= 0)
                throw new Exception("audio_not_ready: 采集未启动或尚无样本，请检查 meo.audio.status()");
            int want = Math.Min(_audioRing.Length, Math.Max(64, (int)Math.Round(sr * Math.Max(10, windowMs) / 1000.0)));
            count = (int)Math.Min(_audioTotalSamples, (long)want);
            if (_audioWindow == null || _audioWindow.Length < want) _audioWindow = new float[want];
            int start = (_audioRingPos - count + _audioRing.Length) % _audioRing.Length;
            int first = Math.Min(count, _audioRing.Length - start);
            Array.Copy(_audioRing, start, _audioWindow, 0, first);
            if (first < count) Array.Copy(_audioRing, 0, _audioWindow, first, count - first);
            return _audioWindow;
        }
    }

    private static void WritePcm16MonoWav(string filePath, IList<float> samples, int sampleRate)
    {
        int count = samples != null ? samples.Count : 0;
        int dataBytes = count * 2;
        using (var fs = new FileStream(filePath, FileMode.Create, FileAccess.Write, FileShare.None))
        using (var bw = new BinaryWriter(fs))
        {
            bw.Write(new byte[] { (byte)'R', (byte)'I', (byte)'F', (byte)'F' });
            bw.Write(36 + dataBytes);
            bw.Write(new byte[] { (byte)'W', (byte)'A', (byte)'V', (byte)'E' });
            bw.Write(new byte[] { (byte)'f', (byte)'m', (byte)'t', (byte)' ' });
            bw.Write(16); // PCM chunk size
            bw.Write((short)1); // PCM
            bw.Write((short)1); // mono
            bw.Write(sampleRate);
            bw.Write(sampleRate * 2);
            bw.Write((short)2);
            bw.Write((short)16);
            bw.Write(new byte[] { (byte)'d', (byte)'a', (byte)'t', (byte)'a' });
            bw.Write(dataBytes);
            for (int i = 0; i < count; i++)
            {
                float clamped = Math.Max(-1.0f, Math.Min(1.0f, samples[i]));
                bw.Write((short)Math.Round(clamped * 32767.0f));
            }
        }
    }

    private static float[] ReadWavMonoFloat(string filePath, out int sampleRate)
    {
        sampleRate = 16000;
        byte[] all = File.ReadAllBytes(filePath);
        if (all.Length < 44) return new float[0];
        int channels = 1, bits = 16, fmtTag = 1;
        int pos = 12;
        int dataOffset = -1, dataLen = 0;
        while (pos + 8 <= all.Length)
        {
            string tag = System.Text.Encoding.ASCII.GetString(all, pos, 4);
            int chunkSize = BitConverter.ToInt32(all, pos + 4);
            pos += 8;
            if (tag == "fmt " && pos + 16 <= all.Length)
            {
                fmtTag = BitConverter.ToInt16(all, pos);
                channels = Math.Max(1, (int)BitConverter.ToInt16(all, pos + 2));
                sampleRate = Math.Max(8000, BitConverter.ToInt32(all, pos + 4));
                bits = Math.Max(8, (int)BitConverter.ToInt16(all, pos + 14));
            }
            else if (tag == "data")
            {
                dataOffset = pos;
                dataLen = Math.Min(chunkSize, all.Length - pos);
                break;
            }
            pos += chunkSize + (chunkSize & 1);
        }
        if (dataOffset < 0 || dataLen <= 0) return new float[0];
        int bps = Math.Max(1, bits / 8);
        int frameBytes = channels * bps;
        int frames = dataLen / frameBytes;
        float[] mono = new float[frames];
        for (int i = 0; i < frames; i++)
        {
            double acc = 0.0;
            int baseOff = dataOffset + i * frameBytes;
            for (int c = 0; c < channels; c++)
            {
                int off = baseOff + c * bps;
                if (fmtTag == 3 && bits == 32) acc += BitConverter.ToSingle(all, off);
                else if (bits == 16) acc += BitConverter.ToInt16(all, off) / 32768.0;
                else if (bits == 32) acc += BitConverter.ToInt32(all, off) / 2147483648.0;
            }
            mono[i] = (float)(acc / channels);
        }
        return mono;
    }

    private static void ComputeAudioSpectrum(float[] samples, int offset, int count, int sr, double freqMinHz, double freqMaxHz, out double rms, out double bandEnergy, out double totalEnergy, out double peakFreqHz, double[] out8Bands)
    {
        rms = 0.0; bandEnergy = 0.0; totalEnergy = 0.0; peakFreqHz = 0.0;
        if (out8Bands != null) { for (int i = 0; i < out8Bands.Length; i++) out8Bands[i] = 0.0; }
        if (samples == null || count < 16) return;
        int end = Math.Min(samples.Length, offset + count);
        int nAvail = Math.Max(0, end - offset);
        if (nAvail < 16) return;

        double sumSq = 0.0;
        for (int i = 0; i < nAvail; i++) { double v = samples[offset + i]; sumSq += v * v; }
        rms = Math.Sqrt(sumSq / nAvail);

        int fftN = NextPow2(Math.Min(2048, Math.Max(128, nAvail)));
        if (_audioReal == null || _audioReal.Length < fftN)
        {
            _audioReal = new double[fftN];
            _audioImag = new double[fftN];
        }
        double[] re = _audioReal;
        double[] im = _audioImag;
        Array.Clear(re, 0, fftN);
        Array.Clear(im, 0, fftN);
        int copyN = Math.Min(nAvail, fftN);
        int srcStart = offset + (nAvail - copyN);
        for (int i = 0; i < copyN; i++)
        {
            double hann = 0.5 * (1.0 - Math.Cos(2.0 * Math.PI * i / Math.Max(1, copyN - 1)));
            re[i] = samples[srcStart + i] * hann;
        }
        Fft1D(re, im, 0, 1, fftN, false);

        int half = fftN / 2;
        double binHz = (double)sr / fftN;
        double bestMag = -1.0;
        double norm = 1.0 / (fftN * fftN);
        for (int k = 1; k < half; k++)
        {
            double freq = k * binHz;
            double mag2 = (re[k] * re[k] + im[k] * im[k]) * norm;
            totalEnergy += mag2;
            if (freq >= freqMinHz && freq <= freqMaxHz)
            {
                bandEnergy += mag2;
                if (mag2 > bestMag) { bestMag = mag2; peakFreqHz = freq; }
            }
            if (out8Bands != null && out8Bands.Length == 8)
            {
                for (int b = 0; b < 8; b++)
                {
                    if (freq >= AudioAnalysisBandsHz[b] && freq < AudioAnalysisBandsHz[b + 1])
                    {
                        out8Bands[b] += mag2;
                        break;
                    }
                }
            }
        }
    }

    private static double[] ExtractAudioFingerprint(float[] samples, int offset, int count, int sr, int numSlices)
    {
        int slices = Math.Max(2, Math.Min(16, numSlices));
        double[] vec = new double[slices * 8];
        if (samples == null || count < 32) return vec;
        int sliceLen = Math.Max(32, count / slices);
        double[] b8 = new double[8];
        double norm2 = 0.0;
        for (int s = 0; s < slices; s++)
        {
            int st = offset + Math.Min(count - 1, s * sliceLen);
            int len = Math.Min(sliceLen, offset + count - st);
            double r, be, te, pf;
            ComputeAudioSpectrum(samples, st, len, sr, 60, sr * 0.5, out r, out be, out te, out pf, b8);
            for (int b = 0; b < 8; b++)
            {
                double val = Math.Log10(1.0 + b8[b] * 1e6);
                vec[s * 8 + b] = val;
                norm2 += val * val;
            }
        }
        double inv = norm2 > 1e-12 ? (1.0 / Math.Sqrt(norm2)) : 0.0;
        for (int i = 0; i < vec.Length; i++) vec[i] *= inv;
        return vec;
    }

    /* ───────────────── Audio RPCs & Scan Checks ───────────────── */

    private static Dictionary<string, object> AudioStartRpc(Dictionary<string, object> p)
    {
        AudioStopInternal(null);
        IntPtr hwnd = GetHwnd(p);
        uint pid = (uint)Math.Max(0, GetInt(p, "pid", 0));
        if (pid == 0 && hwnd != IntPtr.Zero && IsWindow(hwnd))
        {
            uint tmpPid;
            GetWindowThreadProcessId(hwnd, out tmpPid);
            pid = tmpPid;
        }
        string reqMode = GetString(p, "mode").Trim().ToLowerInvariant();
        if (reqMode.Length == 0) reqMode = "auto";
        bool recordBuffer = GetBool(p, "recordBuffer", false);

        _audioStopReq = false;
        var readyEv = new ManualResetEventSlim(false);
        _audioThread = new Thread(() => AudioLoopThread(pid, reqMode, recordBuffer, readyEv));
        _audioThread.IsBackground = true;
        _audioThread.Start();
        readyEv.Wait(4000);

        lock (AudioLock)
        {
            if (!_audioRunning)
            {
                return Ok("ok", false, "error", _audioLastError.Length > 0 ? _audioLastError : "音频捕获启动失败");
            }
            return Ok(
                "ok", true,
                "running", true,
                "mode", _audioMode,
                "pid", _audioPid,
                "sampleRate", _audioSampleRate,
                "recordBuffer", _audioRecordEnabled
            );
        }
    }

    private static Dictionary<string, object> AudioStopInternal(string saveWavPath)
    {
        _audioStopReq = true;
        var t = _audioThread;
        _audioThread = null;
        if (t != null && t.IsAlive)
        {
            try { t.Join(1500); } catch { }
        }
        List<float> recCopy = null;
        int sr = 16000;
        lock (AudioLock)
        {
            _audioRunning = false;
            sr = _audioSampleRate;
            if (_audioRecorded != null && _audioRecorded.Count > 0)
            {
                recCopy = new List<float>(_audioRecorded);
            }
            _audioRecorded = null;
            _audioRecordEnabled = false;
            _audioRing = null;
            _audioRingPos = 0;
            _audioTotalSamples = 0;
            AudioRmsSlots.Clear();
            AudioBandSlots.Clear();
            TrimAudioMemory(false);
        }
        string savedPath = "";
        int recCount = recCopy != null ? recCopy.Count : 0;
        if (!string.IsNullOrEmpty(saveWavPath) && recCopy != null && recCopy.Count > 0)
        {
            string dir = Path.GetDirectoryName(saveWavPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            WritePcm16MonoWav(saveWavPath, recCopy, sr);
            savedPath = saveWavPath;
        }
        return Ok(
            "ok", true,
            "running", false,
            "sampleRate", sr,
            "recordedSamples", recCount,
            "durationMs", sr > 0 ? Math.Round(recCount * 1000.0 / sr, 1) : 0.0,
            "wavPath", savedPath
        );
    }

    private static Dictionary<string, object> AudioStopRpc(Dictionary<string, object> p)
    {
        string saveWavPath = GetString(p, "saveWavPath").Trim();
        return AudioStopInternal(saveWavPath);
    }

    private static Dictionary<string, object> AudioStatusRpc(Dictionary<string, object> p)
    {
        lock (AudioLock)
        {
            double bufMs = (_audioSampleRate > 0 && _audioRing != null)
                ? Math.Min(_audioRing.Length, _audioTotalSamples) * 1000.0 / _audioSampleRate
                : 0.0;
            double recMs = (_audioSampleRate > 0 && _audioRecorded != null)
                ? _audioRecorded.Count * 1000.0 / _audioSampleRate
                : 0.0;
            return Ok(
                "ok", true,
                "running", _audioRunning,
                "mode", _audioMode,
                "pid", _audioPid,
                "sampleRate", _audioSampleRate,
                "bufferedMs", Math.Round(bufMs, 1),
                "recordedMs", Math.Round(recMs, 1),
                "lastRms", Math.Round(_audioLastRms, 5),
                "lastError", _audioLastError
            );
        }
    }

    private static Dictionary<string, object> AudioResetRpc(Dictionary<string, object> p)
    {
        string slot = GetString(p, "slot").Trim();
        lock (AudioLock)
        {
            if (slot.Length == 0) { AudioRmsSlots.Clear(); AudioBandSlots.Clear(); }
            else { AudioRmsSlots.Remove(slot); AudioBandSlots.Remove(slot); }
        }
        return Ok("ok", true, "slot", slot);
    }

    private static Dictionary<string, object> AudioRegisterTemplateRpc(Dictionary<string, object> p)
    {
        string key = GetString(p, "templateKey").Trim();
        if (key.Length == 0) key = GetString(p, "key").Trim();
        if (key.Length == 0 || key.Length > MaxAudioKeyLength) throw new Exception("templateKey 需要 1–128 字符");

        string wavPath = GetString(p, "wavPath").Trim();
        int startMs = Math.Max(0, GetInt(p, "startMs", 0));
        int durationMs = Math.Max(40, Math.Min(3000, GetInt(p, "durationMs", 250)));
        int slices = Math.Max(2, Math.Min(16, GetInt(p, "slices", 6)));

        float[] samples;
        int sr;
        int offset = 0, count = 0;
        if (wavPath.Length > 0)
        {
            samples = ReadWavMonoFloat(wavPath, out sr);
            offset = Math.Min(samples.Length, (int)Math.Round(startMs * sr / 1000.0));
            count = Math.Min(samples.Length - offset, (int)Math.Round(durationMs * sr / 1000.0));
        }
        else
        {
            samples = SnapshotRecentAudio(durationMs, out sr, out count);
        }
        if (count < 32) throw new Exception("音频样本不足，无法提取声纹模板");

        double[] feat = ExtractAudioFingerprint(samples, offset, count, sr, slices);
        StoreAudioTemplate(key, sr, slices, feat);
        return Ok("ok", true, "templateKey", key, "sampleRate", sr, "durationMs", durationMs, "slices", slices);
    }

    private static Dictionary<string, object> AudioRmsSpikeCheck(Dictionary<string, object> p)
    {
        int windowMs = Math.Max(20, Math.Min(1000, GetInt(p, "windowMs", 60)));
        string slot = GetString(p, "slot").Trim();
        if (slot.Length == 0) slot = GetString(p, "id").Trim();
        if (slot.Length == 0) slot = "default";
        double emaAlpha = Math.Max(0.01, Math.Min(0.8, GetDouble(p, "emaAlpha", 0.15)));
        double minRms = Math.Max(0.0001, GetDouble(p, "minRms", 0.04));
        double minDelta = Math.Max(0.0, GetDouble(p, "minDelta", 0.02));
        double minSpikeRatio = Math.Max(1.05, GetDouble(p, "minSpikeRatio", 2.0));
        int warmupFrames = Math.Max(1, Math.Min(40, GetInt(p, "warmupFrames", 4)));
        bool reset = GetBool(p, "reset", false);

        int sr, sampleCount;
        float[] buf = SnapshotRecentAudio(windowMs, out sr, out sampleCount);
        double sumSq = 0.0;
        for (int i = 0; i < sampleCount; i++) sumSq += buf[i] * buf[i];
        double rms = sampleCount > 0 ? Math.Sqrt(sumSq / sampleCount) : 0.0;
        double rmsDb = rms > 1e-7 ? 20.0 * Math.Log10(rms) : -120.0;

        double baseline = rms, delta = 0.0, spikeRatio = 1.0;
        bool spiked = false;
        int frames = 0;
        lock (AudioLock)
        {
            AudioSlotEma st;
            if (reset || !AudioRmsSlots.TryGetValue(slot, out st))
            {
                st = new AudioSlotEma { Baseline = rms, Frames = 1 };
                CheckAudioSlot(AudioRmsSlots, slot);
                AudioRmsSlots[slot] = st;
                frames = 1;
            }
            else
            {
                baseline = st.Baseline;
                delta = rms - baseline;
                spikeRatio = rms / Math.Max(0.002, baseline);
                frames = st.Frames + 1;
                if (st.Frames >= warmupFrames && rms >= minRms && delta >= minDelta && spikeRatio >= minSpikeRatio)
                {
                    spiked = true;
                    st.Baseline = st.Baseline + (rms - st.Baseline) * (emaAlpha * 0.15);
                }
                else
                {
                    st.Baseline = st.Baseline + (rms - st.Baseline) * emaAlpha;
                }
                st.Frames = frames;
            }
        }
        return Ok(
            "found", spiked,
            "matched", spiked,
            "spiked", spiked,
            "rms", Math.Round(rms, 5),
            "rmsDb", Math.Round(rmsDb, 2),
            "baseline", Math.Round(baseline, 5),
            "delta", Math.Round(delta, 5),
            "spikeRatio", Math.Round(spikeRatio, 3),
            "frames", frames
        );
    }

    private static Dictionary<string, object> AudioBandEnergyCheck(Dictionary<string, object> p)
    {
        int windowMs = Math.Max(25, Math.Min(1000, GetInt(p, "windowMs", 80)));
        double freqMinHz = Math.Max(20.0, GetDouble(p, "freqMinHz", 2000.0));
        double freqMaxHz = Math.Max(freqMinHz + 20.0, GetDouble(p, "freqMaxHz", 7500.0));
        string slot = GetString(p, "slot").Trim();
        if (slot.Length == 0) slot = GetString(p, "id").Trim();
        if (slot.Length == 0) slot = "default";
        double emaAlpha = Math.Max(0.01, Math.Min(0.8, GetDouble(p, "emaAlpha", 0.15)));
        double minBandEnergy = Math.Max(0.0, GetDouble(p, "minBandEnergy", 1e-5));
        double minBandRatio = Math.Max(0.0, Math.Min(1.0, GetDouble(p, "minBandRatio", 0.12)));
        double minSpikeRatio = Math.Max(1.0, GetDouble(p, "minSpikeRatio", 2.0));
        int warmupFrames = Math.Max(1, Math.Min(40, GetInt(p, "warmupFrames", 4)));
        bool reset = GetBool(p, "reset", false);

        int sr, sampleCount;
        float[] buf = SnapshotRecentAudio(windowMs, out sr, out sampleCount);
        double rms, bandEnergy, totalEnergy, peakFreq;
        ComputeAudioSpectrum(buf, 0, sampleCount, sr, freqMinHz, freqMaxHz, out rms, out bandEnergy, out totalEnergy, out peakFreq, null);
        double bandRatio = totalEnergy > 1e-12 ? (bandEnergy / totalEnergy) : 0.0;
        double bandDb = bandEnergy > 1e-12 ? 10.0 * Math.Log10(bandEnergy) : -120.0;

        double baseline = bandEnergy, spikeRatio = 1.0;
        bool spiked = false;
        int frames = 0;
        lock (AudioLock)
        {
            AudioSlotEma st;
            if (reset || !AudioBandSlots.TryGetValue(slot, out st))
            {
                st = new AudioSlotEma { Baseline = bandEnergy, Frames = 1 };
                CheckAudioSlot(AudioBandSlots, slot);
                AudioBandSlots[slot] = st;
                frames = 1;
            }
            else
            {
                baseline = st.Baseline;
                spikeRatio = bandEnergy / Math.Max(1e-7, baseline);
                frames = st.Frames + 1;
                if (st.Frames >= warmupFrames && bandEnergy >= minBandEnergy && bandRatio >= minBandRatio && spikeRatio >= minSpikeRatio)
                {
                    spiked = true;
                    st.Baseline = st.Baseline + (bandEnergy - st.Baseline) * (emaAlpha * 0.15);
                }
                else
                {
                    st.Baseline = st.Baseline + (bandEnergy - st.Baseline) * emaAlpha;
                }
                st.Frames = frames;
            }
        }

        return Ok(
            "found", spiked,
            "matched", spiked,
            "spiked", spiked,
            "bandEnergy", Math.Round(bandEnergy, 8),
            "bandDb", Math.Round(bandDb, 2),
            "bandRatio", Math.Round(bandRatio, 4),
            "peakFreqHz", Math.Round(peakFreq, 1),
            "spikeRatio", Math.Round(spikeRatio, 3),
            "rms", Math.Round(rms, 5),
            "frames", frames
        );
    }

    private static Dictionary<string, object> AudioTemplateMatchCheck(Dictionary<string, object> p)
    {
        string key = GetString(p, "templateKey").Trim();
        if (key.Length == 0) key = GetString(p, "key").Trim();
        int windowMs = Math.Max(40, Math.Min(2000, GetInt(p, "windowMs", 250)));
        double threshold = Math.Max(0.1, Math.Min(1.0, GetDouble(p, "threshold", 0.82)));
        double minRms = Math.Max(0.0, GetDouble(p, "minRms", 0.01));

        AudioTemplateEntry tpl = null;
        lock (AudioLock)
        {
            if (key.Length > 0) AudioTemplates.TryGetValue(key, out tpl);
        }
        if (tpl == null) throw new Exception("未注册音频模板: " + key);

        int sr, sampleCount;
        float[] buf = SnapshotRecentAudio(windowMs, out sr, out sampleCount);
        double sumSq = 0.0;
        for (int i = 0; i < sampleCount; i++) sumSq += buf[i] * buf[i];
        double rms = sampleCount > 0 ? Math.Sqrt(sumSq / sampleCount) : 0.0;
        if (rms < minRms || sampleCount < 32)
        {
            return Ok("found", false, "matched", false, "score", 0.0, "rms", Math.Round(rms, 5));
        }

        double[] cur = ExtractAudioFingerprint(buf, 0, sampleCount, sr, tpl.FrameCount);
        double dot = 0.0;
        int len = Math.Min(cur.Length, tpl.FeatureVec.Length);
        for (int i = 0; i < len; i++) dot += cur[i] * tpl.FeatureVec[i];
        bool matched = dot >= threshold;
        return Ok("found", matched, "matched", matched, "score", Math.Round(dot, 4), "rms", Math.Round(rms, 5));
    }

    /* ───────────────── Offline WAV Multi-Band Timeline Analyzer (GAP-54 + GAP-56) ───────────────── */

    private static Dictionary<string, object> AudioAnalyzeWavRpc(Dictionary<string, object> p)
    {
        string wavPath = GetString(p, "wavPath").Trim();
        if (wavPath.Length == 0 || !File.Exists(wavPath)) throw new Exception("找不到音频文件: " + wavPath);
        int windowMs = Math.Max(20, Math.Min(1000, GetInt(p, "windowMs", 80)));

        int sr;
        float[] samples = ReadWavMonoFloat(wavPath, out sr);
        int winSamples = Math.Max(32, (int)Math.Round(sr * windowMs / 1000.0));
        double durationMs = sr > 0 ? (samples.Length * 1000.0 / sr) : 0.0;

        var tsList = new List<double>();
        if (p != null && p.ContainsKey("timestampsMs") && p["timestampsMs"] is System.Collections.IEnumerable)
        {
            foreach (var item in (System.Collections.IEnumerable)p["timestampsMs"])
            {
                if (item != null) tsList.Add(Convert.ToDouble(item));
            }
        }
        if (tsList.Count == 0)
        {
            int stepMs = Math.Max(20, GetInt(p, "stepMs", 50));
            for (double t = 0; t <= durationMs; t += stepMs) tsList.Add(t);
        }

        double[] b8 = new double[8];
        var framesOut = new List<object>(tsList.Count);
        for (int i = 0; i < tsList.Count; i++)
        {
            double tMs = tsList[i];
            int endIdx = Math.Min(samples.Length, Math.Max(winSamples, (int)Math.Round(tMs * sr / 1000.0)));
            int startIdx = Math.Max(0, endIdx - winSamples);
            double rms, be, te, pf;
            ComputeAudioSpectrum(samples, startIdx, endIdx - startIdx, sr, 60.0, sr * 0.5, out rms, out be, out te, out pf, b8);
            var bandsDb = new double[8];
            var bandsEnergy = new double[8];
            for (int b = 0; b < 8; b++)
            {
                bandsEnergy[b] = Math.Round(b8[b], 9);
                bandsDb[b] = Math.Round(b8[b] > 1e-12 ? 10.0 * Math.Log10(b8[b]) : -120.0, 2);
            }
            framesOut.Add(new Dictionary<string, object>
            {
                { "t_ms", Math.Round(tMs, 1) },
                { "rms", Math.Round(rms, 5) },
                { "rmsDb", Math.Round(rms > 1e-7 ? 20.0 * Math.Log10(rms) : -120.0, 2) },
                { "totalEnergy", Math.Round(te, 9) },
                { "peakFreqHz", Math.Round(pf, 1) },
                { "bandsEnergy", bandsEnergy },
                { "bandsDb", bandsDb }
            });
        }

        return Ok(
            "ok", true,
            "sampleRate", sr,
            "durationMs", Math.Round(durationMs, 1),
            "bandEdgesHz", AudioAnalysisBandsHz,
            "frames", framesOut
        );
    }
}
