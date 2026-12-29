# Bounded native UI Automation + Win32 ComboBox action helper (GAP-145).
# Strictly scoped to the validated target HWND / PID supplied via environment variables.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class MeoWin32ControlHelper {
    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, StringBuilder lParam);

    private const uint CB_GETCOUNT = 0x0146;
    private const uint CB_GETCURSEL = 0x0147;
    private const uint CB_GETLBTEXT = 0x0148;
    private const uint CB_GETLBTEXTLEN = 0x0149;
    private const uint CB_SETCURSEL = 0x014E;
    private const uint WM_SETTEXT = 0x000C;
    private const uint WM_GETTEXT = 0x000D;
    private const uint WM_GETTEXTLENGTH = 0x000E;
    private const uint WM_COMMAND = 0x0111;
    private const uint BM_CLICK = 0x00F5;
    private const uint CBN_SELCHANGE = 1;
    private const uint EN_CHANGE = 0x0300;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr wParam, string lParam);

    public static string GetClass(IntPtr hwnd) {
        var sb = new StringBuilder(128);
        GetClassNameW(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static List<IntPtr> FindProcessDialogs(uint pid, IntPtr primaryHwnd) {
        var list = new List<IntPtr>();
        if (primaryHwnd != IntPtr.Zero) list.Add(primaryHwnd);
        EnumWindows((h, lp) => {
            if (h == primaryHwnd || !IsWindowVisible(h)) return true;
            uint p;
            GetWindowThreadProcessId(h, out p);
            if (p == pid && GetClass(h) == "#32770") list.Add(h);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    public static bool IsWin32ComboBox(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return false;
        string cls = GetClass(hwnd);
        return string.Equals(cls, "ComboBox", StringComparison.OrdinalIgnoreCase)
            || cls.IndexOf(".COMBOBOX.", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static bool IsWin32Edit(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return false;
        string cls = GetClass(hwnd);
        return string.Equals(cls, "Edit", StringComparison.OrdinalIgnoreCase)
            || cls.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase)
            || cls.IndexOf(".EDIT.", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static bool IsWin32Button(IntPtr hwnd) {
        if (hwnd == IntPtr.Zero) return false;
        string cls = GetClass(hwnd);
        return string.Equals(cls, "Button", StringComparison.OrdinalIgnoreCase)
            || cls.IndexOf(".BUTTON.", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    public static string GetWindowTextSafe(IntPtr hwnd) {
        int len = SendMessageW(hwnd, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero).ToInt32();
        if (len <= 0 || len > 65536) return "";
        var sb = new StringBuilder(len + 2);
        SendMessageW(hwnd, WM_GETTEXT, new IntPtr(sb.Capacity), sb);
        return sb.ToString();
    }

    public static bool SetEditText(IntPtr edit, string text) {
        SendMessageW(edit, WM_SETTEXT, IntPtr.Zero, text ?? "");
        IntPtr parent = GetParent(edit);
        if (parent != IntPtr.Zero) {
            int ctrlId = GetDlgCtrlID(edit);
            IntPtr wParam = new IntPtr(((int)EN_CHANGE << 16) | (ctrlId & 0xFFFF));
            SendMessageW(parent, WM_COMMAND, wParam, edit);
        }
        return GetWindowTextSafe(edit) == (text ?? "");
    }

    public static void ClickButton(IntPtr btn) {
        SendMessageW(btn, BM_CLICK, IntPtr.Zero, IntPtr.Zero);
    }

    public static string[] ReadComboItems(IntPtr combo, out int currentIndex) {
        currentIndex = SendMessageW(combo, CB_GETCURSEL, IntPtr.Zero, IntPtr.Zero).ToInt32();
        int count = SendMessageW(combo, CB_GETCOUNT, IntPtr.Zero, IntPtr.Zero).ToInt32();
        if (count <= 0 || count > 2000) return new string[0];
        var items = new string[count];
        for (int i = 0; i < count; i++) {
            int len = SendMessageW(combo, CB_GETLBTEXTLEN, new IntPtr(i), IntPtr.Zero).ToInt32();
            var sb = new StringBuilder(Math.Max(0, len) + 2);
            SendMessageW(combo, CB_GETLBTEXT, new IntPtr(i), sb);
            items[i] = sb.ToString();
        }
        return items;
    }

    public static bool SelectComboIndex(IntPtr combo, int index) {
        SendMessageW(combo, CB_SETCURSEL, new IntPtr(index), IntPtr.Zero);
        IntPtr parent = GetParent(combo);
        if (parent != IntPtr.Zero) {
            int ctrlId = GetDlgCtrlID(combo);
            IntPtr wParam = new IntPtr(((int)CBN_SELCHANGE << 16) | (ctrlId & 0xFFFF));
            SendMessageW(parent, WM_COMMAND, wParam, combo);
        }
        return SendMessageW(combo, CB_GETCURSEL, IntPtr.Zero, IntPtr.Zero).ToInt32() == index;
    }
}
"@

$targetHandle = [long]$env:MEO_UIA_HWND
$targetProcess = [int]$env:MEO_UIA_PID
$action = [string]$env:MEO_UIA_ACTION
$selAutomationId = [string]$env:MEO_UIA_AUTOMATION_ID
$selName = [string]$env:MEO_UIA_NAME
$selControlType = [string]$env:MEO_UIA_CONTROL_TYPE
$selClassName = [string]$env:MEO_UIA_CLASS_NAME
$selMatchIndex = [int]$env:MEO_UIA_MATCH_INDEX
$itemValue = [string]$env:MEO_UIA_VALUE
$hasItemIndex = $env:MEO_UIA_HAS_ITEM_INDEX -eq '1'
$itemIndex = [int]$env:MEO_UIA_ITEM_INDEX
$includeDialogs = $env:MEO_UIA_INCLUDE_DIALOGS -eq '1'

$roots = [System.Collections.Generic.List[IntPtr]]::new()
if ($includeDialogs) {
    foreach ($h in [MeoWin32ControlHelper]::FindProcessDialogs([uint32]$targetProcess, [IntPtr]$targetHandle)) {
        $roots.Add($h)
    }
} else {
    $roots.Add([IntPtr]$targetHandle)
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$matches = [System.Collections.Generic.List[object]]::new()
$budget = @{ visited = 0; truncated = $false }

function Get-EffectiveControlType($el) {
    $ct = $el.Current.ControlType.ProgrammaticName.Replace('ControlType.', '')
    if ($ct -eq 'Pane' -or $ct -eq 'Custom') {
        $nh = [IntPtr]$el.Current.NativeWindowHandle
        if ([MeoWin32ControlHelper]::IsWin32ComboBox($nh)) { return 'ComboBox' }
        if ([MeoWin32ControlHelper]::IsWin32Edit($nh)) { return 'Edit' }
        if ([MeoWin32ControlHelper]::IsWin32Button($nh)) { return 'Button' }
    }
    return $ct
}

function Matches-Selector($el) {
    if ($el.Current.ProcessId -ne $targetProcess) { return $false }
    $ct = $el.Current.ControlType.ProgrammaticName.Replace('ControlType.', '')
    $effCt = Get-EffectiveControlType $el
    if ($selControlType -and $ct -ne $selControlType -and $effCt -ne $selControlType) { return $false }
    if ($selAutomationId -and [string]$el.Current.AutomationId -ne $selAutomationId) { return $false }
    if ($selName -and [string]$el.Current.Name -ne $selName) { return $false }
    if ($selClassName) {
        $cls = [string]$el.Current.ClassName
        if ($selClassName.Contains('*')) {
            if ($cls -notlike $selClassName) { return $false }
        } elseif ($cls -ne $selClassName) {
            return $false
        }
    }
    return $true
}

function Walk-Find($parent, [int]$depth) {
    $item = $walker.GetFirstChild($parent)
    while ($null -ne $item) {
        if ($depth -gt 8 -or $budget.visited -ge 400) {
            $budget.truncated = $true
            return
        }
        $budget.visited++
        if ($item.Current.ProcessId -eq $targetProcess) {
            if (Matches-Selector $item) {
                $matches.Add($item)
                if ($matches.Count -ge 32) { return }
            }
            Walk-Find $item ($depth + 1)
            if ($budget.truncated -or $matches.Count -ge 32) { return }
        }
        $item = $walker.GetNextSibling($item)
    }
}

foreach ($rh in $roots) {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($rh)
    if ($null -eq $el -or $el.Current.ProcessId -ne $targetProcess) { continue }
    Walk-Find $el 1
    if ($matches.Count -ge 32) { break }
}

if ($matches.Count -eq 0) {
    [Console]::WriteLine((ConvertTo-Json -Depth 4 -Compress -InputObject @{
        ok = $false; found = $false; matchCount = 0; truncated = $budget.truncated; error = '未找到匹配的目标控件'
    }))
    exit 0
}
if ($matches.Count -gt 1 -and $selMatchIndex -lt 0) {
    [Console]::WriteLine((ConvertTo-Json -Depth 4 -Compress -InputObject @{
        ok = $false; found = $false; matchCount = $matches.Count; truncated = $budget.truncated; error = "匹配到 $($matches.Count) 个控件存在歧义，请提供更精确条件或指定 matchIndex"
    }))
    exit 0
}
$pickIdx = if ($selMatchIndex -ge 0) { $selMatchIndex } else { 0 }
if ($pickIdx -ge $matches.Count) {
    [Console]::WriteLine((ConvertTo-Json -Depth 4 -Compress -InputObject @{
        ok = $false; found = $false; matchCount = $matches.Count; error = "matchIndex=$pickIdx 超出匹配数量 $($matches.Count)"
    }))
    exit 0
}

$target = $matches[$pickIdx]
$nativeHwnd = [IntPtr]$target.Current.NativeWindowHandle
$ctName = Get-EffectiveControlType $target
$result = @{
    ok = $true; found = $true; action = $action; matchCount = $matches.Count
    controlType = $ctName; name = [string]$target.Current.Name; automationId = [string]$target.Current.AutomationId
    nativeHwnd = [long]$nativeHwnd
}

if ($action -eq 'invoke') {
    $pat = $null
    if ($target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
        $pat.Invoke()
        $result.method = 'uia_invoke'
    } elseif ([MeoWin32ControlHelper]::IsWin32Button($nativeHwnd)) {
        [MeoWin32ControlHelper]::ClickButton($nativeHwnd)
        $result.method = 'win32_bm_click'
    } else {
        throw "目标控件 ($ctName) 不支持 InvokePattern"
    }
}
elseif ($action -eq 'set_value') {
    $pat = $null
    if ($target.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pat)) {
        $pat.SetValue($itemValue)
        $result.value = $itemValue
        $result.method = 'uia_value'
    } elseif ([MeoWin32ControlHelper]::IsWin32Edit($nativeHwnd)) {
        $setOk = [MeoWin32ControlHelper]::SetEditText($nativeHwnd, $itemValue)
        $result.ok = [bool]$setOk
        $result.value = [MeoWin32ControlHelper]::GetWindowTextSafe($nativeHwnd)
        $result.method = 'win32_wm_settext'
    } else {
        throw "目标控件 ($ctName) 不支持 ValuePattern"
    }
}
elseif ($action -eq 'list_items') {
    if ([MeoWin32ControlHelper]::IsWin32ComboBox($nativeHwnd)) {
        $curSel = -1
        $items = [MeoWin32ControlHelper]::ReadComboItems($nativeHwnd, [ref]$curSel)
        $result.items = @($items)
        $result.selectedIndex = $curSel
        $result.selectedValue = if ($curSel -ge 0 -and $curSel -lt $items.Length) { $items[$curSel] } else { '' }
        $result.method = 'win32_combobox'
    } else {
        $expPat = $null
        $didExpand = $false
        if ($target.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expPat)) {
            if ($expPat.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
                $expPat.Expand()
                $didExpand = $true
                Start-Sleep -Milliseconds 60
            }
        }
        try {
            $foundItems = [System.Collections.Generic.List[string]]::new()
            $selectedIdx = -1
            $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
            $children = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
            for ($i = 0; $i -lt $children.Count -and $i -lt 500; $i++) {
                $ch = $children[$i]
                $foundItems.Add([string]$ch.Current.Name)
                $sp = $null
                if ($ch.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp) -and $sp.Current.IsSelected) {
                    $selectedIdx = $i
                }
            }
            $result.items = $foundItems.ToArray()
            $result.selectedIndex = $selectedIdx
            $result.selectedValue = if ($selectedIdx -ge 0 -and $selectedIdx -lt $foundItems.Count) { $foundItems[$selectedIdx] } else { '' }
            $result.method = 'uia_list'
        } finally {
            if ($didExpand -and $null -ne $expPat) { try { $expPat.Collapse() } catch {} }
        }
    }
}
elseif ($action -eq 'select_item') {
    if ([MeoWin32ControlHelper]::IsWin32ComboBox($nativeHwnd)) {
        $curSel = -1
        $items = [MeoWin32ControlHelper]::ReadComboItems($nativeHwnd, [ref]$curSel)
        $targetIdx = -1
        if ($hasItemIndex) {
            $targetIdx = $itemIndex
        } else {
            for ($i = 0; $i -lt $items.Length; $i++) {
                if ($items[$i] -eq $itemValue) { $targetIdx = $i; break }
            }
        }
        if ($targetIdx -lt 0 -or $targetIdx -ge $items.Length) {
            throw "ComboBox 未找到目标项 (index=$itemIndex, value=$itemValue, total=$($items.Length))"
        }
        $selectedOk = [MeoWin32ControlHelper]::SelectComboIndex($nativeHwnd, $targetIdx)
        $result.ok = [bool]$selectedOk
        $result.selectedIndex = $targetIdx
        $result.selectedValue = $items[$targetIdx]
        $result.items = @($items)
        $result.method = 'win32_combobox'
    } else {
        $expPat = $null
        $didExpand = $false
        if ($target.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expPat)) {
            if ($expPat.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
                $expPat.Expand()
                $didExpand = $true
                Start-Sleep -Milliseconds 60
            }
        }
        try {
            $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ListItem)
            $children = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
            $picked = $null
            $pickedIdx = -1
            for ($i = 0; $i -lt $children.Count; $i++) {
                if ($hasItemIndex) {
                    if ($i -eq $itemIndex) { $picked = $children[$i]; $pickedIdx = $i; break }
                } elseif ([string]$children[$i].Current.Name -eq $itemValue) {
                    $picked = $children[$i]; $pickedIdx = $i; break
                }
            }
            if ($null -eq $picked) {
                throw "未在控件选项中找到目标项 (index=$itemIndex, value=$itemValue, total=$($children.Count))"
            }
            $selPat = $null
            if ($picked.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
                $selPat.Select()
            } else {
                throw '目标选项不支持 SelectionItemPattern'
            }
            $result.selectedIndex = $pickedIdx
            $result.selectedValue = [string]$picked.Current.Name
            $result.method = 'uia_selection_item'
        } finally {
            if ($didExpand -and $null -ne $expPat) { try { $expPat.Collapse() } catch {} }
        }
    }
}
else {
    throw "不支持的控件动作: $action"
}

[Console]::WriteLine((ConvertTo-Json -Depth 4 -Compress -InputObject $result))
