# Installs one version of a ShowTrak app with its real Squirrel installer,
# updates it to the next from a local folder (RELEASES and the full nupkg),
# starts it, uninstalls it, and then installs the new version the way a user
# does, by running its Setup.exe. After each step it records what the machine
# is left with: the shortcuts and the folder they start in, the Run value, the
# uninstall entry, the installed folders, the running processes and the
# profile. Fails when a check does.
#
# Meant for a throwaway Windows machine (a hosted CI runner): it installs and
# removes the app for the current user.
param(
  [Parameter(Mandatory)] [string] $Repo,
  [Parameter(Mandatory)] [string] $OldTag,
  [Parameter(Mandatory)] [string] $NewVersion,
  [string] $NewTag = '',
  [string] $NewRun = '',
  [string] $NewArtifact = 'make-windows-latest-standard',
  [Parameter(Mandatory)] [string] $ExeName,
  [Parameter(Mandatory)] [string] $ProfileFolder,
  [string] $IdentityFile = '',
  [string] $ProbeUrl = '',
  [string] $Work = (Join-Path $env:RUNNER_TEMP 'installer-check')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:Failures = New-Object System.Collections.Generic.List[string]
$script:Facts = [ordered]@{}
$script:Root = $null
$script:LastLeft = ''
$script:LogLinesSeen = @{}

function Say($Message) { Write-Host $Message }
function Section($Title) { Write-Host ''; Write-Host "=== $Title" }
function Check($Condition, $Message) {
  if ($Condition) { Say "  ok    $Message" }
  else { Say "  FAIL  $Message"; $script:Failures.Add($Message) }
}
# 3.32.0-beta.7 is 3.32.0-beta7 to Squirrel (NuGet has no dot there).
function NuGetVersion($Version) { $Version -replace '-([A-Za-z]+)\.(\d+)$', '-$1$2' }
function Short($Path) {
  if (-not $Path) { return '' }
  $Text = "$Path"
  foreach ($Pair in @(@($env:LOCALAPPDATA, '%LOCALAPPDATA%'), @($env:APPDATA, '%APPDATA%'), @($env:USERPROFILE, '%USERPROFILE%'))) {
    $Text = [regex]::Replace($Text, [regex]::Escape($Pair[0]), $Pair[1], 'IgnoreCase')
  }
  $Text
}
function Hash($File) { (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLower() }
function Run($File, $Arguments, $Seconds, $What) {
  $Options = @{ FilePath = $File; PassThru = $true }
  if ($Arguments) { $Options.ArgumentList = $Arguments }
  $Started = Get-Date
  $Process = Start-Process @Options
  [void] $Process.Handle # without this the exit code is not kept
  if (-not $Process.WaitForExit($Seconds * 1000)) { throw "$What did not finish in $Seconds seconds" }
  Say "  $What`: exit code $($Process.ExitCode), $([int]((Get-Date) - $Started).TotalSeconds) s"
  $Process.ExitCode
}
# "C:\x\Update.exe" --processStart "app.exe" -> the program and the rest.
function Split-Command($Value) {
  if ("$Value" -match '^\s*"([^"]+)"\s*(.*)$') { return [pscustomobject]@{ File = $Matches[1]; Rest = $Matches[2] } }
  if ("$Value" -match '^\s*(\S+)\s*(.*)$') { return [pscustomobject]@{ File = $Matches[1]; Rest = $Matches[2] } }
  $null
}

$OldVersion = $OldTag.TrimStart('v')
$OldNuGet = NuGetVersion $OldVersion
$NewNuGet = NuGetVersion $NewVersion
$ProfilePath = Join-Path $env:APPDATA $ProfileFolder
$Marker = Join-Path $ProfilePath 'installer-check-marker.txt'
$Programs = [Environment]::GetFolderPath('Programs')
$Desktop = [Environment]::GetFolderPath('Desktop')
$Shell = New-Object -ComObject WScript.Shell

# --- the installers ---------------------------------------------------------
Section "Installers: $Repo $OldVersion -> $NewVersion"
Say "  Windows $([Environment]::OSVersion.Version), PowerShell $($PSVersionTable.PSVersion), elevated: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))"
Say "  Start Menu: $(Short $Programs)   Desktop: $(Short $Desktop)"
New-Item -ItemType Directory -Force $Work | Out-Null
$OldDir = Join-Path $Work 'old'; $NewDir = Join-Path $Work 'new'; $Feed = Join-Path $Work 'feed'
foreach ($Dir in $OldDir, $NewDir, $Feed) { New-Item -ItemType Directory -Force $Dir | Out-Null }
gh release download $OldTag --repo $Repo --pattern '*Setup.exe' --dir $OldDir
if ($LASTEXITCODE -ne 0) { throw "could not download $OldTag" }
if ($NewRun) {
  gh run download $NewRun --repo $Repo --name $NewArtifact --dir $NewDir
  if ($LASTEXITCODE -ne 0) { throw "could not download the artifact $NewArtifact of run $NewRun" }
  Say "  the $NewVersion files are the artifact $NewArtifact of workflow run $NewRun"
} else {
  gh release download $NewTag --repo $Repo --pattern '*Setup.exe' --pattern 'RELEASES' --pattern '*-full.nupkg' --dir $NewDir
  if ($LASTEXITCODE -ne 0) { throw "could not download $NewTag" }
  Say "  the $NewVersion files are the published release $NewTag"
}
$OldSetup = Get-ChildItem $OldDir -Recurse -Filter '*Setup.exe' | Select-Object -First 1
$NewSetup = Get-ChildItem $NewDir -Recurse -Filter '*Setup.exe' | Select-Object -First 1
$NewReleases = Get-ChildItem $NewDir -Recurse -Filter 'RELEASES' | Select-Object -First 1
$NewPackage = Get-ChildItem $NewDir -Recurse -Filter '*-full.nupkg' | Select-Object -First 1
Check ($null -ne $OldSetup) "the $OldVersion Setup.exe was downloaded"
Check ($null -ne $NewSetup -and $null -ne $NewReleases -and $null -ne $NewPackage) "the $NewVersion Setup.exe, RELEASES and full nupkg are there"
if ($script:Failures.Count) { exit 1 }
Copy-Item $NewReleases.FullName, $NewPackage.FullName $Feed
foreach ($File in $OldSetup, $NewSetup, $NewReleases, $NewPackage) {
  Say ("  {0}  {1:N0} bytes  sha256 {2}" -f $File.Name, $File.Length, (Hash $File.FullName))
}
Say "  RELEASES: $((Get-Content $NewReleases.FullName -Raw).Trim())"
Check ($NewPackage.Name -like "*$NewNuGet-full.nupkg") "the package is version $NewNuGet"

# --- looking at the machine -------------------------------------------------
function AppProcesses {
  if (-not $script:Root) { return @() }
  @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($script:Root, [StringComparison]::OrdinalIgnoreCase) })
}
function Shortcuts {
  $Found = @()
  foreach ($Place in @($Programs, $Desktop) | Where-Object { $_ -and (Test-Path $_) }) {
    foreach ($File in Get-ChildItem $Place -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue) {
      $Link = $Shell.CreateShortcut($File.FullName)
      $Mine = $script:Root -and ("$($Link.TargetPath)".StartsWith($script:Root, [StringComparison]::OrdinalIgnoreCase) -or "$($Link.WorkingDirectory)".StartsWith($script:Root, [StringComparison]::OrdinalIgnoreCase))
      if ($Mine) {
        $Found += [pscustomobject]@{
          File = $File.FullName; Where = $(if ($Desktop -and $File.FullName.StartsWith($Desktop, [StringComparison]::OrdinalIgnoreCase)) { 'Desktop' } else { 'Start Menu' })
          Target = $Link.TargetPath; Arguments = $Link.Arguments; StartIn = $Link.WorkingDirectory; Icon = $Link.IconLocation
        }
      }
    }
  }
  $Found
}
function RunValues {
  $Key = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue
  if (-not $Key -or -not $script:Root) { return @() }
  $Leaf = Split-Path $script:Root -Leaf
  @($Key.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' -and "$($_.Value)" -like "*$Leaf*" } |
    ForEach-Object { [pscustomobject]@{ Name = $_.Name; Value = "$($_.Value)" } })
}
function UninstallEntry {
  if (-not $script:Root) { return $null }
  Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { "$($_.InstallLocation) $($_.UninstallString)".IndexOf($script:Root, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
}
function ProfileFiles {
  if (-not (Test-Path $ProfilePath)) { return @() }
  @(Get-ChildItem $ProfilePath -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch '\\(Logs|compile-cache|Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|blob_storage|Session Storage|Local Storage|Network|Shared Dictionary|Crashpad)\\' } |
    ForEach-Object { $_.FullName.Substring($ProfilePath.Length + 1) } | Sort-Object)
}
function Identity {
  if (-not $IdentityFile) { return $null }
  $File = Join-Path $ProfilePath $IdentityFile
  if (-not (Test-Path $File)) { return $null }
  try { (Get-Content $File -Raw | ConvertFrom-Json).UUID } catch { $null }
}
# Scheduled tasks and firewall rules that name the app: listed so that
# anything an install adds or an uninstall leaves is seen.
function MachineWide {
  $Words = 'showtrak'
  $Tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { "$($_.TaskName) $($_.Actions.Execute)" -match $Words } | ForEach-Object { "$($_.TaskPath)$($_.TaskName)" })
  $Rules = @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -match $Words } | ForEach-Object { Short $_.Program } | Sort-Object -Unique)
  $Named = @(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match $Words } | ForEach-Object { $_.DisplayName } | Sort-Object -Unique)
  Say "  scheduled tasks naming the app: $(if ($Tasks.Count) { $Tasks -join ', ' } else { 'none' })"
  Say "  firewall rules for the app's programs: $(if ($Rules.Count) { $Rules -join ', ' } else { 'none' }); by name: $(if ($Named.Count) { $Named -join ', ' } else { 'none' })"
}
function SquirrelLog($What, [switch] $Everything) {
  # What Squirrel itself wrote since the last look: the hooks it ran and anything that went wrong.
  $Places = @((Join-Path $env:LOCALAPPDATA 'SquirrelTemp'))
  if ($script:Root) { $Places += $script:Root }
  foreach ($File in ($Places | Where-Object { Test-Path $_ } | ForEach-Object { Get-ChildItem $_ -Filter 'Squirrel*.log' -File -ErrorAction SilentlyContinue })) {
    $Lines = @(Get-Content $File.FullName -ErrorAction SilentlyContinue)
    $Seen = [int] $script:LogLinesSeen[$File.FullName]
    if ($Lines.Count -lt $Seen) { $Seen = 0 }
    $script:LogLinesSeen[$File.FullName] = $Lines.Count
    if ($Lines.Count -eq $Seen) { continue }
    $New = @($Lines | Select-Object -Skip $Seen)
    $Telling = @($New | Where-Object { $Everything -or $_ -match 'squirrel-|[Hh]ook|ERROR|WARN|Exception|Couldn|Failed|shortcut|[Dd]elet' })
    Say "  Squirrel's $(Short $File.FullName) after $What`: $($New.Count) new line(s), $($Telling.Count) shown"
    foreach ($Line in ($Telling | Select-Object -First 40)) {
      $Text = Short $Line
      Say "     $($Text.Substring(0, [Math]::Min(300, $Text.Length)))"
    }
  }
}
function Leftovers {
  if (-not $script:Root -or -not (Test-Path $script:Root)) { return 'nothing, the folder is gone' }
  $Left = @(Get-ChildItem $script:Root -Force | ForEach-Object {
      if ($_.PSIsContainer) {
        $Inside = @(Get-ChildItem $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue)
        $Names = if ($Inside.Count -gt 0 -and $Inside.Count -le 6) { ': ' + (($Inside | ForEach-Object Name) -join ', ') } else { '' }
        "$($_.Name) ($($Inside.Count) files, $([int](($Inside | Measure-Object Length -Sum).Sum / 1MB)) MB$Names)"
      } else { $_.Name }
    })
  if ($Left.Count) { $Left -join '; ' } else { 'an empty folder' }
}
# What the installed version has in its app.asar, for the packages a build may leave out.
function Packed($Version) {
  $Resources = Join-Path $script:Root "app-$(NuGetVersion $Version)\resources"
  $List = Join-Path $Work "asar-$Version.txt"
  npx --yes '@electron/asar' list (Join-Path $Resources 'app.asar') > $List 2>$null
  $Entries = @(Get-Content $List -ErrorAction SilentlyContinue)
  if ($Entries.Count -eq 0) { Say "  (could not list the app.asar of $Version)"; return }
  $Count = { param($Pattern) @($Entries | Where-Object { $_ -match $Pattern }).Count }
  $Addons = @(Get-ChildItem (Join-Path $Resources 'app.asar.unpacked') -Recurse -Filter '*.node' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) ($([int]($_.Length / 1KB)) KB)" })
  Say "  packed in $Version`: app.asar $([int]((Get-Item (Join-Path $Resources 'app.asar')).Length / 1MB)) MB, $($Entries.Count) entries; @types: $(& $Count '^[\\/]node_modules[\\/]@types[\\/]'); sqlite3 deps and src: $(& $Count '^[\\/]node_modules[\\/]sqlite3[\\/](deps|src)([\\/]|$)'); picocolors: $(& $Count '^[\\/]node_modules[\\/]picocolors[\\/]'); electron-squirrel-startup: $(& $Count '^[\\/]node_modules[\\/]electron-squirrel-startup[\\/]'); native addons: $(if ($Addons.Count) { $Addons -join ', ' } else { 'none' })"
}
function Snapshot($Label) {
  Section "State: $Label"
  if ($script:Root -and (Test-Path $script:Root)) {
    Say "  install folder $(Short $script:Root): $((Get-ChildItem $script:Root -Force | ForEach-Object { $_.Name }) -join ', ')"
  } else { Say '  install folder: not there' }
  $Links = @(Shortcuts)
  if ($Links.Count -eq 0) { Say '  shortcuts: none' }
  foreach ($Link in $Links) {
    Say "  shortcut [$($Link.Where)] $(Short $Link.File)"
    Say "     target   $(Short $Link.Target) $($Link.Arguments)"
    Say "     start in $(Short $Link.StartIn)"
    Say "     icon     $(Short $Link.Icon)"
  }
  $Runs = @(RunValues)
  if ($Runs.Count -eq 0) { Say '  Run value: none' }
  foreach ($Run in $Runs) { Say "  Run value $($Run.Name) = $(Short $Run.Value)" }
  $Entry = UninstallEntry
  if ($Entry) {
    Say "  uninstall entry: $($Entry.DisplayName) | version $($Entry.DisplayVersion) | $(Short $Entry.UninstallString)"
    Say "     quiet: $(Short $Entry.QuietUninstallString) | icon $(Short $Entry.DisplayIcon)"
  } else { Say '  uninstall entry: none' }
  $Running = @(AppProcesses)
  if ($Running.Count) {
    $Groups = $Running | Group-Object { Short $_.ExecutablePath } | ForEach-Object { "$($_.Count) x $($_.Name)" }
    Say "  running: $($Groups -join '; ')"
  } else { Say '  running: nothing' }
  $Files = @(ProfileFiles)
  Say "  profile $(Short $ProfilePath): $($Files.Count) file(s)$(if ($Files.Count) { ': ' + (($Files | Select-Object -First 30) -join ', ') })"
  $Id = Identity
  $IdHash = $null; $IdWritten = $null
  if ($Id) {
    $IdHash = (Hash (Join-Path $ProfilePath $IdentityFile)).Substring(0, 12)
    $IdWritten = (Get-Item (Join-Path $ProfilePath $IdentityFile)).LastWriteTimeUtc.ToString('HH:mm:ss')
  }
  if ($IdentityFile) { Say "  identity in $IdentityFile`: $(if ($Id) { "present, file sha256 $IdHash, last written $IdWritten UTC" } else { 'none' })" }
  [pscustomobject]@{ Links = $Links; Runs = $Runs; Entry = $Entry; Running = $Running; Files = $Files; Identity = $Id; IdentityHash = $IdHash; IdentityWritten = $IdWritten }
}

# --- the steps --------------------------------------------------------------
function WaitQuiet($Seconds = 180) {
  # Until neither a Setup nor an Update.exe is still working.
  $Deadline = (Get-Date).AddSeconds($Seconds)
  do {
    Start-Sleep -Seconds 2
    $Busy = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like '*Setup.exe' -or $_.Name -eq 'Update.exe' -or $_.Name -eq 'squirrel.exe' })
  } while ($Busy.Count -gt 0 -and (Get-Date) -lt $Deadline)
  if ($Busy.Count -gt 0) { Say "  still busy after $Seconds s: $(($Busy | ForEach-Object Name) -join ', ')" }
}
function Stop-App {
  $Running = @(AppProcesses | Where-Object { $_.Name -ne 'Update.exe' })
  foreach ($Process in $Running) { Stop-Process -Id $Process.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
  Say "  stopped $($Running.Count) process(es); still running: $(@(AppProcesses).Count)"
}
function Install($Setup, $Version, [switch] $AsAUser) {
  Section "Install $Version ($(if ($AsAUser) { 'Setup.exe as a user runs it: it starts the app when it is done' } else { 'Setup.exe --silent' }))"
  if (@(AppProcesses).Count) { Stop-App }
  $Before = @(Get-ChildItem $env:LOCALAPPDATA -Directory | ForEach-Object FullName)
  $Code = Run $Setup $(if ($AsAUser) { $null } else { '--silent' }) 300 'Setup.exe'
  WaitQuiet
  Check ($Code -eq 0) 'Setup.exe exits with 0'
  if (-not $script:Root) {
    $New = @(Get-ChildItem $env:LOCALAPPDATA -Directory | Where-Object { $Before -notcontains $_.FullName -and (Test-Path (Join-Path $_.FullName 'Update.exe')) })
    if ($New.Count -eq 1) { $script:Root = $New[0].FullName }
  }
  Check ($null -ne $script:Root -and (Test-Path (Join-Path $script:Root 'Update.exe'))) 'the install folder with Update.exe is there'
  if (-not $script:Root) { throw 'nothing was installed' }
  Check (Test-Path (Join-Path $script:Root "app-$(NuGetVersion $Version)\$ExeName")) "app-$(NuGetVersion $Version)\$ExeName is there"
  SquirrelLog 'the install'
}
function Watch-App($Version, $How) {
  # The app has just been started: wait for it, see it stay up, look at what it says.
  $Wanted = Join-Path $script:Root "app-$(NuGetVersion $Version)\$ExeName"
  $Deadline = (Get-Date).AddSeconds(90)
  do {
    Start-Sleep -Seconds 2
    $Mine = @(AppProcesses | Where-Object { $_.ExecutablePath -ieq $Wanted })
  } while ($Mine.Count -eq 0 -and (Get-Date) -lt $Deadline)
  Check ($Mine.Count -gt 0) "$How`: $ExeName is running from app-$(NuGetVersion $Version)"
  Start-Sleep -Seconds 25
  $Mine = @(AppProcesses | Where-Object { $_.ExecutablePath -ieq $Wanted })
  Check ($Mine.Count -gt 0) "$How`: it is still running 25 seconds later ($($Mine.Count) process(es))"
  if ($ProbeUrl) {
    $Answer = $null
    $Deadline = (Get-Date).AddSeconds(60)
    do {
      try { $Answer = Invoke-WebRequest -Uri $ProbeUrl -TimeoutSec 5 -UseBasicParsing } catch { Start-Sleep -Seconds 3 }
    } while ($null -eq $Answer -and (Get-Date) -lt $Deadline)
    Check ($null -ne $Answer -and $Answer.StatusCode -eq 200) "$How`: it answers on $ProbeUrl$(if ($Answer) { ' (HTTP ' + $Answer.StatusCode + ', ' + "$($Answer.Content)".Length + ' characters)' })"
    $Reported = $null
    if ($Answer) { try { $Json = "$($Answer.Content)" | ConvertFrom-Json; $Reported = @($Json.Version, $Json.Body.Version, $Json.Data.Version) | Where-Object { $_ } | Select-Object -First 1 } catch { $Reported = $null } }
    if ($Reported) { Check ($Reported -eq $Version) "$How`: it reports version $Reported" }
  }
  $Log = Get-ChildItem (Join-Path $ProfilePath 'Logs') -File -Recurse -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
  if ($Log) {
    $Lines = @(Get-Content $Log.FullName -ErrorAction SilentlyContinue)
    $Bad = @($Lines | Where-Object { $_ -match 'uncaught|unhandled|Cannot find module|MODULE_NOT_FOUND|FATAL' })
    Say "  log $($Log.Name): $($Lines.Count) line(s), $($Bad.Count) that look like a crash or a missing module; the last lines:"
    foreach ($Line in ($Lines | Select-Object -Last 6)) { Say "     | $(Short $Line)" }
    foreach ($Line in ($Bad | Select-Object -First 5)) { Say "     ! $(Short $Line)" }
    Check ($Bad.Count -eq 0) "$How`: nothing in the log looks like a crash or a missing module"
  } else { Say '  (no log file yet)' }
}
function Start-App($Version, $Links, $RunValue) {
  $Command = if ($RunValue) { Split-Command $RunValue.Value } else { $null }
  if ($Command) {
    Section "Start $Version the way Windows does at sign-in (the Run value)"
    $Options = @{ FilePath = $Command.File }
    if ($Command.Rest) { $Options.ArgumentList = $Command.Rest }
    Start-Process @Options
    Watch-App $Version 'started from the Run value'
    return
  }
  Section "Start $Version from its Start Menu shortcut"
  $Link = $Links | Where-Object { $_.Where -eq 'Start Menu' } | Select-Object -First 1
  if (-not $Link) { $Link = $Links | Select-Object -First 1 }
  if (-not $Link) { Check $false 'there is a shortcut to start the app from'; return }
  $Options = @{ FilePath = $Link.Target }
  if ($Link.Arguments) { $Options.ArgumentList = $Link.Arguments }
  if ($Link.StartIn -and (Test-Path $Link.StartIn)) { $Options.WorkingDirectory = $Link.StartIn }
  Start-Process @Options
  Watch-App $Version 'started from the shortcut'
}
function Uninstall($Version, $How) {
  Section "Uninstall $Version (Update.exe --uninstall), $How"
  $Code = Run (Join-Path $script:Root 'Update.exe') @('--uninstall', '-s') 180 'Update.exe --uninstall'
  WaitQuiet
  Check ($Code -eq 0) 'the uninstall exits with 0'
  # The files may go a moment after Update.exe has: give them time before looking.
  $Deadline = (Get-Date).AddSeconds(45)
  while ((Get-ChildItem $script:Root -Directory -Filter 'app-*' -ErrorAction SilentlyContinue) -and (Get-Date) -lt $Deadline) { Start-Sleep -Seconds 3 }
  SquirrelLog 'the uninstall' -Everything
  $script:LastLeft = Leftovers
  Say "  left in the install folder: $script:LastLeft"
}
function CheckInstalled($State, $Version, $What) {
  $Folder = Join-Path $script:Root "app-$(NuGetVersion $Version)"
  Check ($State.Links.Count -ge 1) "$What`: there is at least one shortcut ($($State.Links.Count))"
  foreach ($Link in $State.Links) {
    Check ($Link.StartIn -ieq $Folder) "$What`: the $($Link.Where) shortcut starts in app-$(NuGetVersion $Version)"
    Check ($Link.Target -and (Test-Path $Link.Target)) "$What`: the $($Link.Where) shortcut's target exists"
  }
  Check ($null -ne $State.Entry -and @($Version, (NuGetVersion $Version)) -contains $State.Entry.DisplayVersion) "$What`: the uninstall entry says $Version"
}
function Same($A, $B) { (($A | ForEach-Object Value) -join '|') -eq (($B | ForEach-Object Value) -join '|') }
function Told($Runs) { if (@($Runs).Count) { (@($Runs) | ForEach-Object { "$($_.Name) = $(Short $_.Value)" }) -join '; ' } else { 'none' } }

Snapshot 'before anything' | Out-Null
MachineWide

# 1. The old version, as people have it.
Install $OldSetup.FullName $OldVersion
$Installed = Snapshot "$OldVersion installed, not started yet"
CheckInstalled $Installed $OldVersion "$OldVersion installed"
Check ($Installed.Running.Count -eq 0) "$OldVersion installed: the install left nothing running"
Packed $OldVersion
Start-App $OldVersion $Installed.Links $null
New-Item -ItemType Directory -Force $ProfilePath | Out-Null
Set-Content -LiteralPath $Marker -Value "left here under $OldVersion"
$RunningOld = Snapshot "$OldVersion running"
$script:Facts["Shortcuts under $OldVersion"] = ($RunningOld.Links | ForEach-Object { "$($_.Where): $(Short $_.File)" }) -join '; '
$script:Facts["Run value under $OldVersion"] = Told $RunningOld.Runs
if ($IdentityFile) { Check ($null -ne $RunningOld.Identity) "the profile has an identity under $OldVersion" }

# 2. The update, applied while the old version runs, the way the app does it.
Section "Update to $NewVersion (Update.exe --update=<folder with RELEASES and the nupkg>), with $OldVersion running"
$Code = Run (Join-Path $script:Root 'Update.exe') "--update=$Feed" 300 'Update.exe --update'
WaitQuiet
Check ($Code -eq 0) 'the update exits with 0'
Check (Test-Path (Join-Path $script:Root "app-$NewNuGet\$ExeName")) "app-$NewNuGet\$ExeName is there"
SquirrelLog 'the update'
$Updated = Snapshot "updated to $NewVersion, $OldVersion still running"
CheckInstalled $Updated $NewVersion 'after the update'
Check (Same $Updated.Runs $RunningOld.Runs) 'after the update: the Run value is what it was'
$Gone = @($RunningOld.Files | Where-Object { $Updated.Files -notcontains $_ })
Check ($Gone.Count -eq 0) "after the update: no profile file has gone$(if ($Gone.Count) { ' (' + ($Gone -join ', ') + ')' })"
if ($IdentityFile) {
  Check ($Updated.IdentityHash -and $Updated.IdentityHash -eq $RunningOld.IdentityHash) 'after the update: the identity file is byte for byte what it was'
  $script:Facts['Identity file rewritten by the update itself'] = $(if ($Updated.IdentityWritten -eq $RunningOld.IdentityWritten) { 'no' } else { "yes ($($RunningOld.IdentityWritten) -> $($Updated.IdentityWritten))" })
}
$FromNew = @($Updated.Running | Where-Object { $_.ExecutablePath -like "*\app-$NewNuGet\*" })
Check ($FromNew.Count -eq 0) "after the update: nothing was left running from app-$NewNuGet (the update's own run of the new version ended)"
Packed $NewVersion

# 3. The new version, started the way the machine starts it.
Stop-App
Start-App $NewVersion $Updated.Links ($Updated.Runs | Select-Object -First 1)
$RunningNew = Snapshot "$NewVersion running"
$Gone = @($RunningOld.Files | Where-Object { $RunningNew.Files -notcontains $_ })
Check ($Gone.Count -eq 0) "with $NewVersion running: no profile file has gone$(if ($Gone.Count) { ' (' + ($Gone -join ', ') + ')' })"
Check ((Test-Path $Marker) -and ((Get-Content $Marker -Raw).Trim() -eq "left here under $OldVersion")) "with $NewVersion running: a file put in the profile under $OldVersion is untouched"
if ($IdentityFile) {
  Check ($RunningOld.Identity -and $RunningOld.Identity -eq $RunningNew.Identity) "with $NewVersion running: the identity in $IdentityFile is the same as before the update"
  $script:Facts["Identity file under $NewVersion"] = $(if ($RunningNew.IdentityHash -eq $RunningOld.IdentityHash) { 'byte for byte the same' } else { 'same identity, other bytes' }) + $(if ($RunningNew.IdentityWritten -eq $RunningOld.IdentityWritten) { ', not rewritten' } else { ', rewritten at the start' })
}
Check (Same $RunningNew.Runs $RunningOld.Runs) "with $NewVersion running: the Run value is what it was"
$OldStillRunning = @($RunningNew.Running | Where-Object { $_.ExecutablePath -like "*\app-$OldNuGet\*" })
Check ($OldStillRunning.Count -eq 0) "with $NewVersion running: nothing runs from app-$OldNuGet any more"
$script:Facts["Shortcuts under $NewVersion"] = ($RunningNew.Links | ForEach-Object { "$($_.Where): $(Short $_.File)" }) -join '; '
MachineWide

# 4. Uninstall, with the app running as it usually is.
Uninstall $NewVersion 'with the app running'
$script:Facts['Left in the install folder by an uninstall with the app running'] = $script:LastLeft
$Removed = Snapshot "$NewVersion uninstalled"
Check ($Removed.Links.Count -eq 0) 'after the uninstall: no shortcut is left'
Check ($null -eq $Removed.Entry) 'after the uninstall: the uninstall entry is gone'
Check ($Removed.Running.Count -eq 0) 'after the uninstall: nothing is running'
Check (Test-Path $Marker) 'after the uninstall: the profile is still there'
$script:Facts['Run value after the uninstall'] = Told $Removed.Runs

# 5. The new version installed the way a user installs it, onto the profile that was left.
Install $NewSetup.FullName $NewVersion -AsAUser
Section "The installer starts $NewVersion itself"
Watch-App $NewVersion 'started by the installer'
$Fresh = Snapshot "$NewVersion installed afresh and running"
CheckInstalled $Fresh $NewVersion "$NewVersion installed afresh"
if ($IdentityFile) { Check ($RunningOld.Identity -and $RunningOld.Identity -eq $Fresh.Identity) 'installed afresh: the identity is still the same' }
Check (Test-Path $Marker) 'installed afresh: the file put in the profile is still there'
Stop-App
Uninstall $NewVersion 'with the app stopped'
$script:Facts['Left in the install folder by an uninstall with the app stopped'] = $script:LastLeft
$Final = Snapshot 'uninstalled again'
Check ($Final.Links.Count -eq 0) 'at the end: no shortcut is left'
Check ($null -eq $Final.Entry) 'at the end: the uninstall entry is gone'
Check ($Final.Running.Count -eq 0) 'at the end: nothing is running'
MachineWide

# 6. If a Run value outlived the uninstall: what the next sign-in would do with it.
$LeftRun = $Final.Runs | Select-Object -First 1
if ($LeftRun) {
  Section 'The Run value that outlived the uninstall, run as the next sign-in would run it'
  $Command = Split-Command $LeftRun.Value
  $Outcome = 'starts nothing'
  try {
    $Options = @{ FilePath = $Command.File }
    if ($Command.Rest) { $Options.ArgumentList = $Command.Rest }
    Start-Process @Options
    Start-Sleep -Seconds 20
    $Now = @(AppProcesses | Where-Object { $_.Name -ne 'Update.exe' })
    if ($Now.Count) { $Outcome = "starts the app again: $($Now.Count) process(es) from $(Short (Split-Path $Now[0].ExecutablePath -Parent))" }
  } catch { $Outcome = "starts nothing ($($_.Exception.Message))" }
  Say "  $Outcome"
  $script:Facts['The next sign-in after an uninstall'] = $Outcome
  Stop-App
}

Section 'Result'
foreach ($Fact in $script:Facts.GetEnumerator()) { Say "  $($Fact.Key): $($Fact.Value)" }
if ($script:Failures.Count -gt 0) {
  Say "  $($script:Failures.Count) check(s) FAILED:"
  foreach ($Failure in $script:Failures) { Say "   - $Failure" }
  exit 1
}
Say '  every check passed'
