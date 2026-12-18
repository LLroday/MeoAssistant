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

        int capCount;
        long capBytes;
        lock (CaptureLock)
        {
            capCount = Captures.Count;
            capBytes = _totalCaptureBytes;
        }

        int tplCount;
        long tplBytes;
        lock (TemplateLock)
        {
            tplCount = TemplateCache.Count;
            tplBytes = _totalTemplateBytes;
        }

        int shmCount;
        long shmBytes = 0;
        lock (ShmLock)
        {
            shmCount = ShmSlots.Count;
            foreach (var kv in ShmSlotSizes) shmBytes += kv.Value;
        }

        bool dxgiActive;
        lock (DxgiLock)
        {
            dxgiActive = (_dxgiDevice != IntPtr.Zero || _dxgiStaging != IntPtr.Zero || _dxgiReuseBuf != null);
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
            "captureBytes", capBytes,
            "templateCount", tplCount,
            "templateBytes", tplBytes,
            "sourceImageCount", SourceImageCache.Count,
            "sourceImageBytes", _totalSourceImageBytes,
            "sourceFftCount", SourceFftCache.Count,
            "sourceFftBytes", _totalSourceFftBytes,
            "shmSlotCount", shmCount,
            "shmSlotBytes", shmBytes,
            "dxgiActive", dxgiActive,
            "dibActive", dibActive
        );
    }

    private static Dictionary<string, object> TrimMemoryRpc(Dictionary<string, object> p)
    {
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

        int clearedFft = clearFftCache ? ClearSourceFftCache() : 0;
        int clearedTemplates = clearCaches ? ClearTemplateCache() : 0;
        int clearedSourceImages = clearCaches ? ClearSourceImageCache() : 0;
        int clearedShm = 0;
        bool releasedDxgi = false;

        if (releaseCaptureDevices)
        {
            clearedShm = ReleaseIdleShmSlots();
            releasedDxgi = ReleaseIdleDxgi();
            ReleaseIdleFastDib();
            ReleaseRealtimeScratchBuffers();
            ReleaseGuideNavScratch();
            ReleaseRoiDiffScratch(clearCaches);
        }
        else
        {
            ReleaseRealtimeScratchBuffers();
            ReleaseGuideNavScratch();
            ReleaseRoiDiffScratch(false);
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
            "clearedFftEntries", clearedFft,
            "clearedTemplates", clearedTemplates,
            "clearedSourceImages", clearedSourceImages,
            "clearedShmSlots", clearedShm,
            "releasedDxgi", releasedDxgi,
            "beforeManagedBytes", beforeManaged,
            "afterManagedBytes", afterManaged,
            "beforePrivateBytes", beforePrivate,
            "afterPrivateBytes", afterPrivate,
            "beforeWorkingSetBytes", beforeWs,
            "afterWorkingSetBytes", afterWs
        );
    }
}
