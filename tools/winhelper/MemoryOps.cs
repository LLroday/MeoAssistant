using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime;

internal static partial class Program
{
    private static Dictionary<string, object> MemoryStatsRpc()
    {
        long managedBytes = GC.GetTotalMemory(false);
        long privateBytes = 0;
        long workingSetBytes = 0;
        try
        {
            using (var proc = Process.GetCurrentProcess())
            {
                proc.Refresh();
                privateBytes = proc.PrivateMemorySize64;
                workingSetBytes = proc.WorkingSet64;
            }
        }
        catch { }

        int capCount, capOrderCount;
        long capBytes;
        lock (CaptureLock)
        {
            capCount = Captures.Count;
            capOrderCount = CaptureOrder.Count;
            capBytes = _totalCaptureBytes;
        }

        int audioTemplateCount, audioRmsCount, audioBandCount;
        long audioBytes, audioScratch;
        lock (AudioLock)
        {
            audioTemplateCount = AudioTemplates.Count;
            audioRmsCount = AudioRmsSlots.Count;
            audioBandCount = AudioBandSlots.Count;
            audioBytes = _audioTemplateBytes;
            audioScratch = (_audioWindow == null ? 0 : _audioWindow.LongLength * sizeof(float))
                + (_audioReal == null ? 0 : _audioReal.LongLength * sizeof(double) * 2);
        }

        int tplCount;
        long tplBytes;
        lock (TemplateLock)
        {
            tplCount = TemplateCache.Count;
            tplBytes = _totalTemplateBytes;
        }

        int shmCount, shmActive = 0;
        long shmBytes = 0;
        lock (ShmLock)
        {
            shmCount = ShmSlots.Count;
            shmBytes = _shmBytes;
            foreach (var slot in ShmSlots.Values) if (slot.Lease > 0) shmActive++;
        }

        bool dxgiActive;
        lock (DxgiLock)
        {
            dxgiActive = (_dxgiDevice != IntPtr.Zero || _dxgiStaging != IntPtr.Zero || _dxgiReuseBuf != null);
        }

        bool wgcActive;
        lock (WgcLock)
        {
            wgcActive = (_wgcSession != IntPtr.Zero || _wgcD3dDevice != IntPtr.Zero || _wgcStaging != IntPtr.Zero || _wgcReuseBuf != null);
        }

        bool dibActive;
        lock (FastDibLock)
        {
            dibActive = (_dibBmp != IntPtr.Zero || _dibReuseBuf != null);
        }

        return Ok(
            "ok", true,
            "managedBytes", managedBytes,
            "privateBytes", privateBytes,
            "workingSetBytes", workingSetBytes,
            "captureCount", capCount,
            "captureOrderCount", capOrderCount,
            "captureByteLimit", MaxCaptureBudgetBytes,
            "captureBytes", capBytes,
            "audioTemplateCount", audioTemplateCount,
            "audioTemplateBytes", audioBytes,
            "audioTemplateCountLimit", MaxAudioTemplates,
            "audioTemplateByteLimit", MaxAudioTemplateBytes,
            "audioRmsSlots", audioRmsCount,
            "audioBandSlots", audioBandCount,
            "audioSlotLimit", MaxAudioSlots,
            "audioScratchBytes", audioScratch,
            "templateCount", tplCount,
            "templateBytes", tplBytes,
            "sourceImageCount", SourceImageCache.Count,
            "sourceImageBytes", _totalSourceImageBytes,
            "sourceFftCount", SourceFftCache.Count,
            "sourceFftBytes", _totalSourceFftBytes,
            "sourceFftByteLimit", MaxSourceFftBudgetBytes,
            "sourceImageByteLimit", MaxSourceImageBudgetBytes,
            "templateByteLimit", MaxTemplateBudgetBytes,
            "scanScratchBytes", _scanBgraScratch == null ? 0 : _scanBgraScratch.Length,
            "importScratchBytes", _importScratch == null ? 0 : _importScratch.Length,
            "importScratchLimit", ImportScratchLimit,
            "scanBufferGrows", _scanBufferGrows,
            "roiDiffCount", RoiDiffSlots.Count,
            "roiDiffBytes", _roiDiffBytes,
            "roiDiffSlotLimit", MaxRoiDiffSlots,
            "roiDiffByteLimit", MaxRoiDiffBytes,
            "shmSlotCount", shmCount,
            "shmSlotBytes", shmBytes,
            "shmActiveLeases", shmActive,
            "shmSlotLimit", MaxShmSlots,
            "shmByteLimit", MaxShmBytes,
            "dxgiActive", dxgiActive,
            "wgcActive", wgcActive,
            "dibActive", dibActive
        );
    }

    private static Dictionary<string, object> TrimMemoryRpc(Dictionary<string, object> p)
    {
        _importScratch = null;
        int keepCaptures = Math.Max(0, GetInt(p, "keepCaptures", 0));
        bool clearCaches = GetBool(p, "clearCaches", false);
        bool clearFftCache = GetBool(p, "clearFftCache", true);
        bool releaseCaptureDevices = GetBool(p, "releaseCaptureDevices", true);
        bool compactLoh = GetBool(p, "compactLoh", true);
        bool trimWorkingSet = GetBool(p, "trimWorkingSet", true);

        long beforeManaged = GC.GetTotalMemory(false);
        long beforePrivate = 0;
        long beforeWs = 0;
        try
        {
            using (var proc = Process.GetCurrentProcess())
            {
                proc.Refresh();
                beforePrivate = proc.PrivateMemorySize64;
                beforeWs = proc.WorkingSet64;
            }
        }
        catch { }

        int clearedCaptures = 0;
        lock (CaptureLock)
        {
            clearedCaptures = ClearCapturesLocked(keepCaptures);
        }

        int clearedAudio = TrimAudioMemory(clearCaches);
        int clearedFft = clearFftCache ? ClearSourceFftCache() : 0;
        int clearedTemplates = clearCaches ? ClearTemplateCache() : 0;
        int clearedSourceImages = clearCaches ? ClearSourceImageCache() : 0;
        int clearedShm = 0;
        bool releasedDxgi = false;
        bool releasedWgc = false;

        if (releaseCaptureDevices)
        {
            clearedShm = ReleaseIdleShmSlots();
            releasedDxgi = ReleaseIdleDxgi();
            releasedWgc = ReleaseIdleWgc();
            ReleaseIdleFastDib();
            ReleaseRealtimeScratchBuffers();
            ReleaseGuideNavScratch();
            ReleaseRoiDiffScratch(clearCaches);
        }
        else
        {
            ReleaseRealtimeScratchBuffers();
            ReleaseGuideNavScratch();
            ReleaseRoiDiffScratch(clearCaches);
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
                using (var proc = Process.GetCurrentProcess())
                {
                    SetProcessWorkingSetSize(proc.Handle, new IntPtr(-1), new IntPtr(-1));
                }
            }
            catch { }
        }

        long afterManaged = GC.GetTotalMemory(false);
        long afterPrivate = 0;
        long afterWs = 0;
        try
        {
            using (var proc = Process.GetCurrentProcess())
            {
                proc.Refresh();
                afterPrivate = proc.PrivateMemorySize64;
                afterWs = proc.WorkingSet64;
            }
        }
        catch { }

        return Ok(
            "ok", true,
            "clearedCaptures", clearedCaptures,
            "clearedAudioTemplates", clearedAudio,
            "clearedFftEntries", clearedFft,
            "clearedTemplates", clearedTemplates,
            "clearedSourceImages", clearedSourceImages,
            "clearedShmSlots", clearedShm,
            "releasedDxgi", releasedDxgi,
            "releasedWgc", releasedWgc,
            "beforeManagedBytes", beforeManaged,
            "afterManagedBytes", afterManaged,
            "beforePrivateBytes", beforePrivate,
            "afterPrivateBytes", afterPrivate,
            "beforeWorkingSetBytes", beforeWs,
            "afterWorkingSetBytes", afterWs
        );
    }
}
