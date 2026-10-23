# Pre-commit secret scan (heuristic; does not replace manual diff review).
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-secrets.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-secrets.ps1 -Range "--cached"
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-secrets.ps1 -Range "origin/main..HEAD"
# ASCII-only on purpose: Windows PowerShell 5.1 misparses non-ASCII .ps1 files without a BOM.

param(
    [string]$Range = 'HEAD',
    [string]$GitPath = ''
)

$ErrorActionPreference = 'Stop'

# Resolve git: PATH first, then the copy bundled with GitHub Desktop (git is often not on PATH here).
function Resolve-Git {
    param([string]$Explicit)
    if ($Explicit) {
        if (-not (Test-Path $Explicit)) { throw "GitPath does not exist: $Explicit" }
        return (Resolve-Path $Explicit).Path
    }
    $onPath = Get-Command git -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $candidates = @()
    $candidates += Get-ChildItem "$env:LOCALAPPDATA\GitHubDesktop\app-*\resources\app\git\cmd\git.exe" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        ForEach-Object { $_.FullName }
    $candidates += @(
        "$env:ProgramFiles\Git\cmd\git.exe",
        "${env:ProgramFiles(x86)}\Git\cmd\git.exe"
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    throw "git not found. Put git on PATH or pass -GitPath."
}

$git = Resolve-Git -Explicit $GitPath

$patterns = @(
    @{ Name = 'model-api-key';    Regex = '(sk|sk-ant|sk-proj)-[A-Za-z0-9_\-]{16,}' },
    @{ Name = 'github-token';     Regex = 'gh[pousr]_[A-Za-z0-9]{30,}' },
    @{ Name = 'aws-access-key';   Regex = 'AKIA[0-9A-Z]{16}' },
    @{ Name = 'private-key';      Regex = '-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----' },
    @{ Name = 'hardcoded-secret'; Regex = '(?i)(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["''][^"''\s]{12,}["'']' },
    @{ Name = 'cookie-header';    Regex = '(?i)cookie\s*:\s*\S{20,}' }
)

$diff = & $git diff -U0 --no-color $Range 2>$null
if (-not $diff) {
    Write-Host "No diff to scan (range=$Range)."
    exit 0
}

$added = @($diff | Where-Object { $_ -match '^\+' -and $_ -notmatch '^\+\+\+' })
if ($added.Count -eq 0) {
    Write-Host "No added lines (range=$Range)."
    exit 0
}

$hits = @()
foreach ($line in $added) {
    foreach ($p in $patterns) {
        if ($line -match $p.Regex) {
            $hits += [pscustomobject]@{
                Pattern = $p.Name
                Content = ($line.Trim() -replace '(?<=[:=]\s*["''])[^"'']{6,}', '***REDACTED***')
            }
        }
    }
}

if ($hits.Count -eq 0) {
    Write-Host "SECRET SCAN PASS: no sensitive pattern in $($added.Count) added line(s)."
    exit 0
}

Write-Host "SECRET SCAN FAIL: $($hits.Count) suspicious item(s); commit blocked." -ForegroundColor Red
$hits | Format-Table -AutoSize -Wrap
Write-Host "If a hit is a false positive (e.g. a test fixture), confirm manually and justify it in the PR description." -ForegroundColor Yellow
exit 1
