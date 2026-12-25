import { execFileSync } from 'node:child_process';
import path from 'node:path';

// A reproducible two-line OCR target with no dependency on user screenshots or projects.
export function makeOcrFixture(directory) {
  const target = path.join(directory, 'ocr-target.png');
  const program = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Drawing
    $b = [Drawing.Bitmap]::new(480,168)
    $g = [Drawing.Graphics]::FromImage($b)
    $font = [Drawing.Font]::new('Arial',32,[Drawing.FontStyle]::Bold)
    try {
      $g.Clear([Drawing.Color]::White)
      $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
      $g.DrawString('START 12345',$font,[Drawing.Brushes]::Black,24,14)
      $g.DrawString('END 67890',$font,[Drawing.Brushes]::Black,24,96)
      $b.Save($env:MEO_OCR_TEST_IMAGE,[Drawing.Imaging.ImageFormat]::Png)
    } finally { $font.Dispose(); $g.Dispose(); $b.Dispose() }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', program], {
    env: { ...process.env, MEO_OCR_TEST_IMAGE: target }, windowsHide: true, timeout: 15000,
  });
  return target;
}
