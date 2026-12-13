param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Lang = '',
  [string]$Region = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-Json($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

function Fail($message) {
  Write-Json @{ ok = $false; error = [string]$message }
  exit 0
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  Add-Type -AssemblyName System.Drawing
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
} catch {
  Fail ("WinRT unavailable: " + $_.Exception.Message)
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
if ($null -eq $asTaskGeneric) { Fail 'AsTask bridge unavailable' }

function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$workPath = $Path
$offsetX = 0
$offsetY = 0
$tempFile = $null
try {
  if ($Region -and $Region.Trim().Length -gt 0) {
    $parts = $Region.Trim() -split '[,;\s]+'
    if ($parts.Length -ge 4) {
      $rx = [int][double]$parts[0]
      $ry = [int][double]$parts[1]
      $rw = [int][double]$parts[2]
      $rh = [int][double]$parts[3]
      $src = [System.Drawing.Bitmap]::FromFile($Path)
      try {
        $rx = [Math]::Max(0, [Math]::Min($rx, $src.Width - 1))
        $ry = [Math]::Max(0, [Math]::Min($ry, $src.Height - 1))
        $rw = [Math]::Max(1, [Math]::Min($rw, $src.Width - $rx))
        $rh = [Math]::Max(1, [Math]::Min($rh, $src.Height - $ry))
        $rect = New-Object System.Drawing.Rectangle $rx, $ry, $rw, $rh
        $crop = $src.Clone($rect, $src.PixelFormat)
        $tempFile = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("flowforge_ocr_" + [Guid]::NewGuid().ToString('N') + ".png"))
        $crop.Save($tempFile, [System.Drawing.Imaging.ImageFormat]::Png)
        $crop.Dispose()
        $workPath = $tempFile
        $offsetX = $rx
        $offsetY = $ry
      } finally {
        $src.Dispose()
      }
    }
  }

  $storageFile = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($workPath)) ([Windows.Storage.StorageFile])
  $stream = Await ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $software = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = $null
  if ($Lang -and $Lang.Trim().Length -gt 0) {
    try {
      $language = New-Object Windows.Globalization.Language $Lang.Trim()
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    } catch { $engine = $null }
  }
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) {
    $available = ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) -join ','
    Fail ("No OCR language available. Installed: " + $available)
  }

  $result = Await ($engine.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult])
  $imgW = [double]$decoder.PixelWidth
  $imgH = [double]$decoder.PixelHeight
  $textAngle = 0.0
  if ($null -ne $result.TextAngle) { $textAngle = [double]$result.TextAngle }
  $hasAngle = [Math]::Abs($textAngle) -gt 0.05
  $cx = $imgW * 0.5
  $cy = $imgH * 0.5
  $rad = $textAngle * [Math]::PI / 180.0
  $cosA = [Math]::Cos($rad)
  $sinA = [Math]::Sin($rad)
  $lines = @()
  foreach ($line in $result.Lines) {
    $minX = [double]::MaxValue
    $minY = [double]::MaxValue
    $maxX = 0.0
    $maxY = 0.0
    $wordCount = 0
    foreach ($word in $line.Words) {
      $r = $word.BoundingRect
      if ($r.Width -le 0 -or $r.Height -le 0) { continue }
      if ($hasAngle) {
        $rx0 = [double]$r.X; $ry0 = [double]$r.Y
        $rx1 = $rx0 + [double]$r.Width; $ry1 = $ry0 + [double]$r.Height
        $pxArr = @($rx0, $rx1, $rx0, $rx1)
        $pyArr = @($ry0, $ry0, $ry1, $ry1)
        for ($ci = 0; $ci -lt 4; $ci++) {
          $dx = $pxArr[$ci] - $cx
          $dy = $pyArr[$ci] - $cy
          $ox = $cx + $dx * $cosA - $dy * $sinA
          $oy = $cy + $dx * $sinA + $dy * $cosA
          if ($ox -lt $minX) { $minX = $ox }
          if ($oy -lt $minY) { $minY = $oy }
          if ($ox -gt $maxX) { $maxX = $ox }
          if ($oy -gt $maxY) { $maxY = $oy }
        }
      } else {
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      }
      $wordCount++
    }
    if ($wordCount -eq 0) { continue }
    $text = $line.Text
    if (-not $text) { continue }
    $minX = [Math]::Max(0.0, [Math]::Min($imgW - 1.0, $minX))
    $minY = [Math]::Max(0.0, [Math]::Min($imgH - 1.0, $minY))
    $maxX = [Math]::Max($minX + 1.0, [Math]::Min($imgW, $maxX))
    $maxY = [Math]::Max($minY + 1.0, [Math]::Min($imgH, $maxY))
    $left = [int][Math]::Round($minX) + $offsetX
    $top = [int][Math]::Round($minY) + $offsetY
    $width = [Math]::Max(1, [int][Math]::Round($maxX - $minX))
    $height = [Math]::Max(1, [int][Math]::Round($maxY - $minY))
    $lines += @{
      text = $text
      score = 1.0
      x = $left + [int]($width / 2)
      y = $top + [int]($height / 2)
      left = $left
      top = $top
      width = $width
      height = $height
    }
  }
  $stream.Dispose()
  Write-Json @{
    ok = $true
    lines = $lines
    lang = $engine.RecognizerLanguage.LanguageTag
    width = [int]$decoder.PixelWidth
    height = [int]$decoder.PixelHeight
    textAngle = [Math]::Round($textAngle, 3)
  }
} catch {
  Fail ($_.Exception.Message)
} finally {
  if ($tempFile -and (Test-Path $tempFile)) { Remove-Item $tempFile -Force -ErrorAction SilentlyContinue }
}
