# Meguri-Map autostart: register the watchdog task (ASCII only; runs on Windows PowerShell 5.1 and pwsh 7).
#   pwsh -NoProfile -File tools\autostart\install.ps1            # install / update and start now
#   pwsh -NoProfile -File tools\autostart\install.ps1 -Uninstall # remove the task and stop the supervisor (services keep running)
# What it does:
#   1. copies supervisor.mjs / ctl.mjs / launcher.vbs to %LOCALAPPDATA%\Meguri-Map\autostart (survives worktree cleanup)
#   2. writes config.json (root, node, python, env) and launcher.cfg (ASCII, read by the VBS)
#   3. checks syntax before placing: node --check for .mjs, cscript /check for the VBS, ASCII-only for the VBS
#   4. registers task "MeguriMap-Autostart": at logon + every 1 minute, action = wscript.exe //B launcher.vbs (no window)
#   5. runs the task once and waits for the supervisor heartbeat
param(
  [string]$Root = "",
  [switch]$Uninstall
)
$ErrorActionPreference = "Stop"
$TaskName = "MeguriMap-Autostart"
$Src = $PSScriptRoot
$Dest = Join-Path $env:LOCALAPPDATA "Meguri-Map\autostart"

function Stop-Supervisor {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*Meguri-Map*autostart*supervisor.mjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Output "stopped supervisor pid $($_.ProcessId)" }
}

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Stop-Supervisor
  Write-Output "task $TaskName removed (services left running; stop them with: node `"$Dest\ctl.mjs`" stop before uninstalling if wanted)"
  exit 0
}

# --- repository root: the main checkout (git common dir's parent), so services do not run from a worktree ---
if (-not $Root) {
  $common = (& git -C $Src rev-parse --path-format=absolute --git-common-dir).Trim()
  $Root = Split-Path -Parent $common
}
$Root = (Resolve-Path $Root).Path
foreach ($p in "server\server.mjs", "data-svc\server.py", "routing\server.py") {
  if (-not (Test-Path (Join-Path $Root $p))) { throw "not found: $Root\$p" }
}
if ($Root -match '[^\x20-\x7E]') { throw "root path must be ASCII for launcher.vbs: $Root" }

# --- interpreters: node.exe and python.exe (not pythonw: it cut responses in data-svc) ---
$Node = (Get-Command node.exe -ErrorAction Stop).Source
$Python = (Get-Command python.exe -ErrorAction Stop | Where-Object { $_.Source -notlike "*WindowsApps*" } | Select-Object -First 1).Source
if (-not $Python) { throw "python.exe not found (WindowsApps stub is not accepted)" }

# --- syntax checks before placing ---
& $Node --check (Join-Path $Src "supervisor.mjs"); if ($LASTEXITCODE) { throw "supervisor.mjs syntax error" }
& $Node --check (Join-Path $Src "ctl.mjs"); if ($LASTEXITCODE) { throw "ctl.mjs syntax error" }
$vbsBytes = [IO.File]::ReadAllBytes((Join-Path $Src "launcher.vbs"))
if ($vbsBytes | Where-Object { $_ -gt 127 }) { throw "launcher.vbs must be ASCII only" }
& cscript.exe //Nologo //B (Join-Path $Src "launcher.vbs") /check; if ($LASTEXITCODE) { throw "launcher.vbs syntax error (exit $LASTEXITCODE)" }

# --- place files ---
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
foreach ($f in "supervisor.mjs", "ctl.mjs", "launcher.vbs") { Copy-Item (Join-Path $Src $f) (Join-Path $Dest $f) -Force }
$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$cfg = [ordered]@{
  root = $Root; node = $Node; python = $Python; installed_at = (Get-Date).ToString("o"); source = $Src
  env = [ordered]@{ Path = [Environment]::ExpandEnvironmentVariables("$machinePath;$userPath"); USERPROFILE = $env:USERPROFILE; APPDATA = $env:APPDATA; LOCALAPPDATA = $env:LOCALAPPDATA; HOME = $env:USERPROFILE }
}
[IO.File]::WriteAllText((Join-Path $Dest "config.json"), ($cfg | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
[IO.File]::WriteAllText((Join-Path $Dest "launcher.cfg"), "root=$Root`r`nnode=$Node`r`n", [Text.Encoding]::ASCII)
& cscript.exe //Nologo //B (Join-Path $Dest "launcher.vbs") /check; if ($LASTEXITCODE) { throw "placed launcher.vbs failed to parse" }

# --- register the task ---
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument "//B //Nologo `"$Dest\launcher.vbs`"" -WorkingDirectory $Dest
$tLogon = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$tEvery = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($tLogon, $tEvery) -Settings $settings -Principal $principal `
  -Description "Meguri-Map: keep 8740/8741/8742 running (supervisor.mjs). Stop: node `"$Dest\ctl.mjs`" stop" -Force | Out-Null

# --- start now and wait for the heartbeat ---
$status = Join-Path $Root "_bulk\autostart\status.json"
Stop-Supervisor  # an older supervisor keeps old code; services it started are detached and keep running
$before = if (Test-Path $status) { (Get-Item $status).LastWriteTimeUtc } else { [datetime]::MinValue }
Start-ScheduledTask -TaskName $TaskName
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  if ((Test-Path $status) -and (Get-Item $status).LastWriteTimeUtc -gt $before) { break }
  Start-Sleep -Milliseconds 500
}
& $Node (Join-Path $Dest "ctl.mjs") status
Write-Output "task: $TaskName  files: $Dest  root: $Root"
