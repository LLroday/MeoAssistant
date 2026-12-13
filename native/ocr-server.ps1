$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-Json($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 8
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  Add-Type -AssemblyName System.Drawing
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
} catch {
  Write-Json @{ id = $null; ok = $false; error = ("WinRT unavailable: " + $_.Exception.Message) }
  exit 1
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
if ($null -eq $asTaskGeneric) {
  Write-Json @{ id = $null; ok = $false; error = 'AsTask bridge unavailable' }
  exit 1
}

function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$EngineCache = @{}
function Get-OcrEngine([string]$langTag) {
  $key = if ($langTag) { $langTag.Trim() } else { '' }
  if ($EngineCache.ContainsKey($key)) { return $EngineCache[$key] }
  $eng = $null
  if ($key.Length -gt 0) {
    try {
      $language = New-Object Windows.Globalization.Language $key
      $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    } catch { $eng = $null }
  }
  if ($null -eq $eng) {
    $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $eng) {
    $available = ([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }) -join ','
    throw ("No OCR language available. Installed: " + $available)
  }
  $EngineCache[$key] = $eng
  return $eng
}

# Warm up default OCR engine on startup.
try {
  $null = Get-OcrEngine ''
} catch {
  Write-Json @{ id = $null; ok = $false; error = $_.Exception.Message }
  exit 1
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $trimmed = $line.Trim()
  if ($trimmed.Length -eq 0) { continue }
  $req = $null
  try {
    $req = $trimmed | ConvertFrom-Json
  } catch {
    Write-Json @{ id = $null; ok = $false; error = 'JSON parse error' }
    continue
  }
  if ($req.method -eq 'shutdown') {
    Write-Json @{ id = $req.id; ok = $true }
    break
  }
  if ($req.method -eq 'ping') {
    Write-Json @{ id = $req.id; ok = $true }
    continue
  }
  $reqId = $req.id
  try {
    $imgPath = [string]$req.path
    if (-not $imgPath) {
      Write-Json @{ id = $reqId; ok = $false; error = 'Empty image path' }
      continue
    }
    $imgPath = [System.IO.Path]::GetFullPath($imgPath)
    if (-not (Test-Path $imgPath)) {
      Write-Json @{ id = $reqId; ok = $false; error = ("Image not found: " + $imgPath) }
      continue
    }
    $lang = if ($null -ne $req.lang) { [string]$req.lang } else { '' }
    $engine = Get-OcrEngine $lang
    $storageFile = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
    $stream = Await ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
      $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $software = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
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
      foreach ($ocrLine in $result.Lines) {
        $minX = [double]::MaxValue
        $minY = [double]::MaxValue
        $maxX = 0.0
        $maxY = 0.0
        $wordCount = 0
        foreach ($word in $ocrLine.Words) {
          $r = $word.BoundingRect
          if ($r.Width -le 0 -or $r.Height -le 0) { continue }
          if ($hasAngle) {
            # WinRT OcrEngine returns BoundingRect in de-rotated space around image center;
            # project all 4 corners back to original image pixels by +TextAngle (GAP-48).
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
        $txt = $ocrLine.Text
        if (-not $txt) { continue }
        $minX = [Math]::Max(0.0, [Math]::Min($imgW - 1.0, $minX))
        $minY = [Math]::Max(0.0, [Math]::Min($imgH - 1.0, $minY))
        $maxX = [Math]::Max($minX + 1.0, [Math]::Min($imgW, $maxX))
        $maxY = [Math]::Max($minY + 1.0, [Math]::Min($imgH, $maxY))
        $left = [int][Math]::Round($minX)
        $top = [int][Math]::Round($minY)
        $width = [Math]::Max(1, [int][Math]::Round($maxX - $minX))
        $height = [Math]::Max(1, [int][Math]::Round($maxY - $minY))
        $lines += @{
          text = $txt
          score = 1.0
          x = $left + [int]($width / 2)
          y = $top + [int]($height / 2)
          left = $left
          top = $top
          width = $width
          height = $height
        }
      }
      Write-Json @{
        id = $reqId
        ok = $true
        lines = $lines
        lang = $engine.RecognizerLanguage.LanguageTag
        width = [int]$decoder.PixelWidth
        height = [int]$decoder.PixelHeight
        textAngle = [Math]::Round($textAngle, 3)
      }
    } finally {
      $stream.Dispose()
    }
  } catch {
    Write-Json @{ id = $reqId; ok = $false; error = $_.Exception.Message }
  }
}
