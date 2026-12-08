$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
$output = Join-Path $PSScriptRoot 'activity-window.exe'
$source = Join-Path $PSScriptRoot 'activity-window.cs'
$references = '/reference:System.Drawing.dll,System.Windows.Forms.dll,System.Runtime.Serialization.dll,System.Xml.dll'
& $compiler /nologo /target:winexe /optimize+ /codepage:65001 "/out:$output" $references $source
if ($LASTEXITCODE -ne 0) { throw 'Could not build the Claude activity window.' }
