# Single-window, read-only UI Automation probe. Configuration consists only of
# validated numbers supplied in the child process environment.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
$targetHandle = [long]$env:MEO_UIA_HWND
$targetProcess = [int]$env:MEO_UIA_PID
$limit = [int]$env:MEO_UIA_LIMIT
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$targetHandle)
if (!$root -or $root.Current.ProcessId -ne $targetProcess -or $root.Current.NativeWindowHandle -ne $targetHandle) {
    throw 'UI Automation target changed'
}
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$controls = [System.Collections.Generic.List[object]]::new()
$budget = @{ visited = 0; truncated = $false }
$types = @('Button', 'CheckBox', 'ComboBox', 'Edit', 'Hyperlink', 'ListItem', 'MenuItem', 'RadioButton',
    'Slider', 'Spinner', 'SplitButton', 'TabItem', 'TreeItem', 'DataItem', 'HeaderItem', 'Thumb')

function Read-ControlChildren($parent, [int]$depth) {
    $item = $walker.GetFirstChild($parent)
    while ($null -ne $item) {
        if ($depth -gt 8 -or $budget.visited -ge 320 -or $controls.Count -ge $limit) {
            $budget.truncated = $true
            return
        }
        $budget.visited++
        if ($item.Current.ProcessId -eq $targetProcess -and !$item.Current.IsPassword) {
            $type = $item.Current.ControlType.ProgrammaticName.Replace('ControlType.', '')
            # Some WinForms providers expose HWND-backed buttons as Pane. Keep
            # the actual UIA type, never infer behavior, and never include generic
            # panes or edit classes on the strength of a native class name alone.
            $buttonClass = $type -eq 'Pane' -and $item.Current.FrameworkId -eq 'WinForm' -and $item.Current.ClassName -match '^WindowsForms\d+\.BUTTON\.'
            if (($type -in $types -or $buttonClass) -and !$item.Current.IsOffscreen -and $item.Current.IsEnabled) {
                $box = $item.Current.BoundingRectangle
                if (!$box.IsEmpty -and $box.Width -gt 0 -and $box.Height -gt 0) {
                    $identifier = [string]$item.Current.AutomationId
                    $label = [string]$item.Current.Name
                    if ($label.Length -gt 128) { $label = '' }
                    if ($identifier.Length -gt 128 -or $identifier -eq [string]$item.Current.NativeWindowHandle) { $identifier = '' }
                    if ($identifier -or $label) {
                        $controls.Add(@{
                            automationId = $identifier; name = $label; controlType = $type
                            buttonClass = $buttonClass
                            left = $box.Left; top = $box.Top; width = $box.Width; height = $box.Height
                        })
                    }
                }
            }
            Read-ControlChildren $item ($depth + 1)
            if ($budget.truncated) { return }
        }
        $item = $walker.GetNextSibling($item)
    }
}

Read-ControlChildren $root 1
[Console]::WriteLine((ConvertTo-Json -Depth 4 -Compress -InputObject @{
    controls = $controls.ToArray(); truncated = $budget.truncated; visited = $budget.visited
}))
