# Run after packaging/windows.ps1 or with an existing Cargo release build.
# Uses an isolated HKCU key for LAYOUT_TEST and fully isolated UNKEY/RUNKEY/
# shortcuts/mutex for non-LAYOUT_TEST builds so real user uninstall entries,
# desktop shortcuts and running instances are never touched.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$root = (Get-Location).Path
. "$PSScriptRoot\windows.ps1"
$version = Get-TernReleaseVersion $root
$futureVersion = [version]::new($version.Major, $version.Minor, ($version.Build + 1))
$payload = Get-TernWindowsPayload $root
$nsis = @("$env:LOCALAPPDATA\tauri\NSIS\makensis.exe","$([Environment]::GetFolderPath('ProgramFilesX86'))\NSIS\makensis.exe") |
    Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$nsis) { throw 'Install NSIS 3 first' }
$csc = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
if (!(Test-Path -LiteralPath $csc -PathType Leaf)) {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
}
if (!(Test-Path -LiteralPath $csc -PathType Leaf)) { throw 'The Windows .NET Framework C# compiler is required for test fixtures' }

function Build-Fixture([string]$source, [string]$output, [string]$kind = 'winexe', [string[]]$references = @()) {
    & $csc /nologo /platform:x64 "/target:$kind" "/out:$output" @references $source
    if ($LASTEXITCODE) { throw "Could not build test fixture $output" }
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

public static class TernLinkReader {
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"),
     InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path,
                     int capacity, IntPtr findData, uint flags);
    }

    public static string Target(string path) {
        object link = Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("00021401-0000-0000-C000-000000000046")));
        try {
            ((IPersistFile)link).Load(path, 0);
            var result = new StringBuilder(32768);
            ((IShellLinkW)link).GetPath(result, result.Capacity, IntPtr.Zero, 4);
            return result.ToString();
        } finally {
            Marshal.FinalReleaseComObject(link);
        }
    }
}
'@

function Assert-NoUninstallCall([string]$dir) {
    if (Test-Path -LiteralPath (Join-Path $dir 'uninstall-was-called.txt')) {
        throw 'Upgrade invoked Uninstall.exe'
    }
}

function Assert-CleanStaging([string]$dir) {
    $leftovers = @(Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -ne 'extensions' -and $_.Name -ne 'portable-data' })
    if ($leftovers.Count) {
        throw "Rollback/staging directories left behind: $($leftovers.FullName -join ', ')"
    }
}

# Build payload fixtures once so relaunch tests never execute the real GUI app
# (which would contend on Local\app.ssh-as.desktop with the user's session).
$fixtureStage = New-Item -ItemType Directory -Path (Join-Path $payload.Target ("test-nsis-"+[Guid]::NewGuid()))
$fixtureStagePath = (Resolve-Path $fixtureStage.FullName).Path
function Remove-TestDirectory([string]$path) {
    if (!(Test-Path -LiteralPath $path)) { return }
    $directory = Get-Item -LiteralPath $path
    $rootPrefix = $fixtureStagePath.TrimEnd('\') + '\'
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($directory.FullName -ne $fixtureStagePath -and !$directory.FullName.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase))) {
        throw "Refusing to remove a path outside the upgrade fixture: $path"
    }
    Remove-Item -LiteralPath $directory.FullName -Recurse -Force
}

function Stop-TestCopies([string]$path) {
    $prefix = $path.TrimEnd('\') + '\'
    Get-CimInstance Win32_Process -Filter "Name='TernTTY.exe' OR Name='ssh.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
        ForEach-Object {
            $process = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
            if ($process -and $process.Path -eq $_.ExecutablePath) {
                Stop-Process -InputObject $process -Force -ErrorAction SilentlyContinue
                [void]$process.WaitForExit(5000)
            }
        }
}

try {
@'
using System;
using System.IO;
public class NextFixture { public static void Main(string[] args) {
    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "new-launch.log"), string.Join(" ", args));
    System.Threading.Thread.Sleep(TimeSpan.FromSeconds(60));
} }
'@ | Set-Content -LiteralPath "$fixtureStagePath\NextFixture.cs" -Encoding UTF8
Build-Fixture "$fixtureStagePath\NextFixture.cs" "$fixtureStagePath\fixture-new.exe"
Set-Content -LiteralPath "$fixtureStagePath\fixture-new.dll" -Value 'fake-dll-payload' -Encoding ASCII
$fixtureNewExe = "$fixtureStagePath\fixture-new.exe"
$fixtureNewDll = "$fixtureStagePath\fixture-new.dll"
$fixtureNewHash = (Get-FileHash $fixtureNewExe).Hash

# ---------------------------------------------------------------------------
# Part 1: LAYOUT_TEST isolated build (existing coverage + failure cleanup)
# ---------------------------------------------------------------------------
$layoutSetup = Join-Path $fixtureStagePath 'layout-test.exe'
$layoutSub = "Software\TernTTY\InstallerLayoutTest-$([Guid]::NewGuid().ToString('N'))"
& $nsis /V2 /INPUTCHARSET UTF8 /DLAYOUT_TEST "/DVERSION=$futureVersion" "/DUNKEY=$layoutSub" "/DTEST_OUTFILE=$layoutSetup" "/DSOURCE_EXE=$fixtureNewExe" "/DSOURCE_DLL=$fixtureNewDll" packaging/windows.nsi
if ($LASTEXITCODE) { throw 'Failed to build test installer' }
$owner = $bystander = $child = $peer = $null
$key="HKCU:\$layoutSub"
if(Test-Path -LiteralPath $key){ throw 'Layout test key in use' }
$stage=New-Item -ItemType Directory -Path (Join-Path $fixtureStagePath 'layout')
$stagePath = (Resolve-Path $stage.FullName).Path
try {
$dir=(New-Item -ItemType Directory -Path "$stagePath\中文 🧪 install test").FullName
$other=(New-Item -ItemType Directory -Path "$stagePath\other").FullName
$exe=Join-Path $dir 'TernTTY.exe'
# Fake old app: records argv to launch.log, spawns ssh.exe child and waits.
@'
fn main() {
       let me = std::env::current_exe().unwrap();
       if me.file_stem().unwrap() == "TernTTY" {
           let args: Vec<String> = std::env::args().skip(1).collect();
           std::fs::write(me.with_file_name("launch.log"), args.join(" ")).unwrap();
           let mut child = std::process::Command::new(me.with_file_name("ssh.exe")).spawn().unwrap();
           let _ = child.wait();
       } else {
           std::thread::sleep(std::time::Duration::from_secs(60));
       }
}
'@ | rustc - -o "$stagePath\fixture.exe"
if ($LASTEXITCODE){throw "fixture failed"}
Copy-Item -LiteralPath "$stagePath\fixture.exe" -Destination $exe
Copy-Item -LiteralPath $exe -Destination $other
Copy-Item -LiteralPath $exe -Destination "$dir\ssh.exe"
Copy-Item -LiteralPath $exe -Destination "$other\ssh.exe"
# A fake Uninstall.exe that writes a marker if ever executed by the installer.
@'
using System;
using System.IO;
public class FakeUninstall { public static void Main() {
    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "uninstall-was-called.txt"), "called");
} }
'@ | Set-Content -LiteralPath "$stagePath\FakeUninstall.cs" -Encoding UTF8
Build-Fixture "$stagePath\FakeUninstall.cs" "$fixtureStagePath\fake-uninstall.exe"
Copy-Item -LiteralPath "$fixtureStagePath\fake-uninstall.exe" -Destination "$dir\Uninstall.exe"
New-Item -Path $key -Force | Out-Null
New-ItemProperty -LiteralPath $key -Name InstallLocation -Value $dir | Out-Null
$owner=Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
$bystander=Start-Process -FilePath "$other\TernTTY.exe" -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 500
if ($owner.HasExited -or $bystander.HasExited){throw 'fixture did not start'}
$a=$b=$null
for($i=0;$i -lt 120 -and (!$a -or !$b);$i++){
    if(!$a){$a=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($owner.Id) AND Name='ssh.exe'" | Select-Object -First 1}
    if(!$b){$b=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($bystander.Id) AND Name='ssh.exe'" | Select-Object -First 1}
    if(!$a -or !$b){Start-Sleep -Milliseconds 250}
}
if (!$a -or !$b -or $a.ExecutablePath -ne "$dir\ssh.exe" -or $b.ExecutablePath -ne "$other\ssh.exe"){throw "Unexpected child $($a.ExecutablePath) or $($b.ExecutablePath)"}
$child=Get-Process -Id $a.ProcessId
$peer=Get-Process -Id $b.ProcessId
$busy=[Threading.Mutex]::new($false,"Local\TernTTY.Work.$($owner.Id)")
function Invoke-LayoutTest([string]$options,[int]$expected=0){
    $result=Start-Process -FilePath $layoutSetup -ArgumentList "/S $options" -WindowStyle Hidden -PassThru
    $result.WaitForExit()
    if($result.ExitCode -ne $expected){throw "Installer $options returned $($result.ExitCode), expected $expected"}
}
Invoke-LayoutTest '/FAILSTAGE' 4
if($owner.HasExited){throw 'Failed staging interrupted the old application'}
Assert-CleanStaging $dir
try {Invoke-LayoutTest '' 3}finally{$busy.Dispose()}
if($owner.HasExited){throw 'Blocked upgrade interrupted running work'}
Assert-CleanStaging $dir
# Running copy without --background relaunches in foreground.
$p=Start-Process -FilePath $layoutSetup -ArgumentList '/S','/DESKTOP=1','/AUTOSTART=1' -WindowStyle Hidden -PassThru; $p.WaitForExit()
"Test exit $($p.ExitCode), stopped=$($owner.HasExited), bystander alive=$(!$bystander.HasExited), version=$((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
if ($p.ExitCode -ne 0 -or !$owner.HasExited -or $bystander.HasExited -or (Get-FileHash -LiteralPath $exe).Hash -ne $fixtureNewHash){throw 'upgrade test failed'}
for($i=0;$i -lt 20 -and !(Test-Path "$dir\new-launch.log");$i++){Start-Sleep -Milliseconds 100}
if (!(Test-Path "$dir\new-launch.log")) { throw 'Running upgrade did not auto-launch new exe' }
if (([string](Get-Content "$dir\new-launch.log" -Raw) + "").Trim() -ne '') { throw "Expected foreground relaunch, got '$(Get-Content "$dir\new-launch.log" -Raw)'" }
"Child exited=$($child.HasExited); peer still alive=$(!$peer.HasExited)"
if(!$child.HasExited -or $peer.HasExited){throw 'Child process check failed'}
Stop-TestCopies $dir
Assert-NoUninstallCall $dir
Assert-CleanStaging $dir
function Test-LayoutOptions([bool]$desktop,[string]$run){
    foreach($link in @("Menu","Desktop")){
        $path="$dir\$link.lnk"
        if($link -eq "Desktop" -and !$desktop){
            if(Test-Path -LiteralPath $path){throw 'Unexpected desktop shortcut'}
        }else{
            $actual=[TernLinkReader]::Target($path)
            if($actual -ne $exe){throw "Invalid $link shortcut, expected '$exe', got '$actual'"}
        }
    }
    if([string](Get-ItemProperty -LiteralPath $key).TernTTY -ne $run){throw 'Unexpected startup registration'}
}
$expected='"'+$exe+'" --background'
Test-LayoutOptions $true $expected
Invoke-LayoutTest '/UPDATE /NORUN'
Test-LayoutOptions $true $expected
Invoke-LayoutTest '/DESKTOP=0 /AUTOSTART=0 /NORUN'
Invoke-LayoutTest '/UPDATE /NORUN'
Test-LayoutOptions $false ''
Set-ItemProperty -LiteralPath $key -Name TernTTY -Value 'other'
Invoke-LayoutTest '/AUTOSTART=1 /NORUN'
Test-LayoutOptions $false 'other'
Remove-ItemProperty -LiteralPath $key -Name TernTTY

# Old process started with --background must relaunch with --background.
# Reinstall the old fixture binary first so StopInstalledCopies sees the fixture.
Copy-Item -LiteralPath "$stagePath\fixture.exe" -Destination $exe -Force
$bgProc = Start-Process -FilePath $exe -ArgumentList '--background' -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 500
if (Test-Path "$dir\new-launch.log") { Remove-Item "$dir\new-launch.log" -Force }
Invoke-LayoutTest '' 0
for($i=0;$i -lt 20 -and !(Test-Path "$dir\new-launch.log");$i++){Start-Sleep -Milliseconds 100}
$launched = Get-CimInstance Win32_Process -Filter "Name='TernTTY.exe'" |
    Where-Object { $_.ExecutablePath -eq $exe -and $_.ProcessId -ne $bystander.Id }
if (-not $launched) { throw 'Running upgrade did not relaunch the app' }
foreach ($l in $launched) {
    if ($l.CommandLine -notmatch '--background') { throw "Expected --background relaunch, got: $($l.CommandLine)" }
}
Stop-TestCopies $dir
if (([string](Get-Content "$dir\new-launch.log" -Raw) + "").Trim() -ne '--background') { throw "new-launch.log recorded '$(Get-Content "$dir\new-launch.log" -Raw)', expected --background" }
'Background relaunch preserved --background'

Invoke-LayoutTest '/UPDATE /NORUN' 0
Test-LayoutOptions $false ''

$hash=(Get-FileHash -LiteralPath $exe).Hash
Invoke-LayoutTest '/FAILSWAP /NORUN' 4
if((Get-FileHash -LiteralPath $exe).Hash -ne $hash){throw 'Rollback failed'}
Assert-CleanStaging $dir
'Busy check, shortcuts, preferences, unrelated startup and rollback passed'

@'
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Windows.Forms;

public sealed class UpgradeFixture : Form {
    readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    readonly int pid = Process.GetCurrentProcess().Id;
    readonly string mode;
    Mutex work;

    UpgradeFixture(string mode) {
        this.mode = mode;
        Text = "TernTTY";
        ShowInTaskbar = false;
        Opacity = 0;
    }

    protected override void OnShown(EventArgs args) {
        base.OnShown(args);
        File.WriteAllText(Path.Combine(root, "window-ready.txt"), pid.ToString());
    }

    protected override void WndProc(ref Message message) {
        if (message.Msg == 0x10) {
            using (var upgrade = EventWaitHandle.OpenExisting(@"Local\TernTTY.Upgrade." + pid)) {
                if (!upgrade.WaitOne(0)) { throw new InvalidOperationException("Upgrade event was not signaled"); }
            }
            if (mode == "busy" && work == null) {
                work = new Mutex(false, @"Local\TernTTY.Work." + pid);
            }
            File.WriteAllText(Path.Combine(root, "close-requested.txt"), mode);
            if (mode != "graceful") { return; }
            File.WriteAllText(Path.Combine(root, "graceful-exit.txt"), pid.ToString());
        }
        base.WndProc(ref message);
    }

    [STAThread]
    public static void Main(string[] args) {
        using (var form = new UpgradeFixture(args[0])) {
            Application.Run(form);
            if (form.work != null) { form.work.Dispose(); }
        }
    }
}
'@ | Set-Content -LiteralPath "$stagePath\UpgradeFixture.cs" -Encoding UTF8
Build-Fixture "$stagePath\UpgradeFixture.cs" "$stagePath\window.exe" 'winexe' @('/reference:System.Windows.Forms.dll')

function Start-UpgradeFixture([string]$directory, [string]$mode) {
    foreach ($marker in 'window-ready.txt','close-requested.txt','graceful-exit.txt') {
        Remove-Item -LiteralPath (Join-Path $directory $marker) -ErrorAction SilentlyContinue
    }
    $appPath = Join-Path $directory 'TernTTY.exe'
    Copy-Item -LiteralPath "$stagePath\window.exe" -Destination $appPath -Force
    $process = Start-Process -FilePath $appPath -ArgumentList $mode -WindowStyle Hidden -PassThru
    $ready = Join-Path $directory 'window-ready.txt'
    for ($i = 0; $i -lt 100 -and !$process.HasExited; $i++) {
        if ((Test-Path -LiteralPath $ready) -and (Get-Content -LiteralPath $ready -Raw) -eq "$($process.Id)") {
            return $process
        }
        Start-Sleep -Milliseconds 50
    }
    throw "Fixture window failed to start: $mode"
}

$peerDir = (New-Item -ItemType Directory -Path "$stagePath\peer-window").FullName
$windowPeer = Start-UpgradeFixture $peerDir 'graceful'
$graceful = Start-UpgradeFixture $dir 'graceful'
Invoke-LayoutTest '/UPDATE /NORUN'
if (!$graceful.HasExited -or (Get-Content -LiteralPath "$dir\graceful-exit.txt" -Raw) -ne "$($graceful.Id)") {
    throw 'Expected graceful shutdown after WM_CLOSE with the upgrade event'
}
if ((Get-FileHash -LiteralPath $exe).Hash -ne $fixtureNewHash) { throw 'Graceful upgrade did not replace the executable' }

$unresponsive = Start-UpgradeFixture $dir 'timeout'
$clock = [Diagnostics.Stopwatch]::StartNew()
Invoke-LayoutTest '/UPDATE /NORUN'
if ($clock.Elapsed.TotalSeconds -lt 2.9 -or !$unresponsive.HasExited -or
    (Get-Content -LiteralPath "$dir\close-requested.txt" -Raw) -ne 'timeout' -or
    (Test-Path -LiteralPath "$dir\graceful-exit.txt")) {
    throw 'Unresponsive process did not receive WM_CLOSE and then time out'
}
if ((Get-FileHash -LiteralPath $exe).Hash -ne $fixtureNewHash) { throw 'Timeout fallback did not replace the executable' }

$midWait = Start-UpgradeFixture $dir 'busy'
$before = (Get-FileHash -LiteralPath $exe).Hash
Invoke-LayoutTest '/UPDATE /NORUN' 3
if ($midWait.HasExited -or (Get-Content -LiteralPath "$dir\close-requested.txt" -Raw) -ne 'busy' -or
    (Get-FileHash -LiteralPath $exe).Hash -ne $before) {
    throw 'Work started during the grace period must prevent termination and replacement'
}
Assert-CleanStaging $dir
Stop-TestCopies $dir
if ($windowPeer.HasExited -or (Test-Path -LiteralPath "$peerDir\close-requested.txt")) {
    throw 'Installer sent WM_CLOSE to a bystander with the same window title'
}
'Graceful WM_CLOSE, timeout fallback, busy during wait, and same-title bystander checks passed'

Remove-ItemProperty -LiteralPath $key -Name InstallLocation
$fresh=Join-Path $stagePath 'FreshSetup'
Invoke-LayoutTest "/NORUN /D=$fresh"
if(!(Test-Path -LiteralPath "$fresh\Desktop.lnk") -or !(Test-Path -LiteralPath "$fresh\Menu.lnk") -or (Get-ItemProperty -LiteralPath $key).TernTTY){throw "First install defaults failed"}
'First install defaults passed'
$baseline = Get-ChildItem -LiteralPath (Join-Path $root 'release') -Recurse -File -Filter 'TernTTY-*-Windows-x64-Portable.zip' -ErrorAction SilentlyContinue |
    ForEach-Object {
        $candidate = $null
        if ($_.Name -match '\ATernTTY-([0-9]+\.[0-9]+\.[0-9]+)-Windows-x64-Portable\.zip\z' -and
            [version]::TryParse($Matches[1], [ref]$candidate) -and $candidate -lt $version) {
            [PSCustomObject]@{ File = $_.FullName; Version = $candidate }
        }
    } | Sort-Object Version -Descending | Select-Object -First 1
if($baseline){
    $archive=[IO.Compression.ZipFile]::OpenRead($baseline.File)
    try{
        $entry = $archive.GetEntry('TernTTY/TernTTY.exe')
        if (!$entry) { throw "Missing TernTTY.exe in $($baseline.File)" }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,"$fresh\TernTTY.exe",$true)
    } finally {$archive.Dispose()}
    $old=(Get-Item -LiteralPath "$fresh\TernTTY.exe").VersionInfo.ProductVersion
    if($old -cne "$($baseline.Version)" -and $old -cne "$($baseline.Version).0"){
        throw "Baseline $($baseline.File) has unexpected ProductVersion '$old'"
    }
    Invoke-LayoutTest '/UPDATE /NORUN'
    if((Get-FileHash -LiteralPath "$fresh\TernTTY.exe").Hash -ne $fixtureNewHash){throw "Upgrade from $($baseline.Version) failed"}
    if([TernLinkReader]::Target("$fresh\Desktop.lnk") -ne "$fresh\TernTTY.exe"){throw 'Desktop shortcut lost during upgrade'}
    "Previous $($baseline.Version) executable replaced in isolated directory"
} else {
    "SKIP optional historical payload: no Windows x64 Portable.zip older than $version under release"
}
$portable=New-Item -ItemType Directory -Path "$other\portable-data"
$p=Start-Process -FilePath $layoutSetup -ArgumentList '/S',"/D=$other" -WindowStyle Hidden -PassThru; $p.WaitForExit()
"Portable protection exit $($p.ExitCode), still running=$(!$bystander.HasExited)"
if ($p.ExitCode -eq 0 -or $bystander.HasExited){throw 'portable protection failed'}
} finally {
    Stop-TestCopies $stagePath
    Remove-Item -LiteralPath $key -ErrorAction SilentlyContinue
    Remove-TestDirectory $stagePath
}

# ---------------------------------------------------------------------------
# Part 2: Full (non-LAYOUT_TEST) installer with isolated UNKEY / RUNKEY /
# shortcuts / APP_MUTEX. Uses both a fake old/new payload and the real release
# payload to verify real two-pass silent setup overwrites and registry state.
# ---------------------------------------------------------------------------
$fullStage = New-Item -ItemType Directory -Path (Join-Path $fixtureStagePath 'full')
$fullStagePath = (Resolve-Path $fullStage.FullName).Path
$suffix = [Guid]::NewGuid().ToString('N').Substring(0,8)
$unSub = "Software\TernTTY\FullUpgradeTest-$suffix"
$runSub = "Software\TernTTY\FullUpgradeTestRun-$suffix"
$unPs = "HKCU:\$unSub"
$runPs = "HKCU:\$runSub"
$deskLnk = Join-Path $fullStagePath 'desk\TernTTY.lnk'
$menuLnk = Join-Path $fullStagePath 'menu\TernTTY.lnk'
New-Item -ItemType Directory -Path (Split-Path $deskLnk), (Split-Path $menuLnk) | Out-Null
$appMutex = "Local\TernTTY.TestApp.$suffix"
try {
    @'
using System;
using System.IO;
public class FakeApp { public static void Main(string[] args) {
    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "launched.txt"), string.Join(" ", args));
    System.Threading.Thread.Sleep(TimeSpan.FromSeconds(60));
} }
'@ | Set-Content -LiteralPath "$fullStagePath\FakeApp.cs" -Encoding UTF8
Build-Fixture "$fullStagePath\FakeApp.cs" "$fullStagePath\fake-new.exe"
Build-Fixture "$fullStagePath\FakeApp.cs" "$fullStagePath\fake-old.exe"
@'
public class DummyDll { public static int Value = 42; }
'@ | Set-Content -LiteralPath "$fullStagePath\DummyDll.cs" -Encoding UTF8
Build-Fixture "$fullStagePath\DummyDll.cs" "$fullStagePath\new-loader.dll" 'library'
Build-Fixture "$fullStagePath\DummyDll.cs" "$fullStagePath\old-loader.dll" 'library'
Copy-Item -LiteralPath "$fixtureStagePath\fake-uninstall.exe" -Destination $fullStagePath

function Seed-OldInstall([string]$TargetDir, [string]$StartupValue = '') {
    Stop-TestCopies $TargetDir
    Remove-TestDirectory $TargetDir
    New-Item -ItemType Directory -Path $TargetDir | Out-Null
    Copy-Item "$fullStagePath\fake-old.exe" "$TargetDir\TernTTY.exe"
    Copy-Item "$fullStagePath\old-loader.dll" "$TargetDir\WebView2Loader.dll"
    Copy-Item "$fullStagePath\fake-uninstall.exe" "$TargetDir\Uninstall.exe"
    if (Test-Path -LiteralPath $unPs) { Remove-Item -LiteralPath $unPs -Recurse -Force }
    New-Item -Path $unPs -Force | Out-Null
    Set-ItemProperty -LiteralPath $unPs -Name DisplayName -Value 'TernTTY'
    Set-ItemProperty -LiteralPath $unPs -Name DisplayVersion -Value '0.5.0' # Synthetic old fixture only.
    Set-ItemProperty -LiteralPath $unPs -Name InstallLocation -Value $TargetDir
    Set-ItemProperty -LiteralPath $unPs -Name UninstallString -Value "`"$TargetDir\Uninstall.exe`""
    New-Item -Path $runPs -Force | Out-Null
    if ($StartupValue) {
        Set-ItemProperty -LiteralPath $runPs -Name TernTTY -Value $StartupValue
    } elseif (Get-ItemProperty -LiteralPath $runPs -Name TernTTY -ErrorAction SilentlyContinue) {
        Remove-ItemProperty -LiteralPath $runPs -Name TernTTY
    }
    if (Test-Path -LiteralPath $deskLnk) { Remove-Item -LiteralPath $deskLnk -Force }
    if (Test-Path -LiteralPath $menuLnk) { Remove-Item -LiteralPath $menuLnk -Force }
}

function Invoke-FullSetup([string]$file, [string]$arguments, [int]$expected = 0) {
    $r = Start-Process -FilePath $file -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $r.WaitForExit()
    if ($r.ExitCode -ne $expected) { throw "Full setup ($arguments) exited $($r.ExitCode), expected $expected" }
}

function Assert-OldIntact([string]$TargetDir, [string]$ExeHash, [string]$DllHash) {
    if ((Get-FileHash "$TargetDir\TernTTY.exe").Hash -ne $ExeHash) { throw 'Old TernTTY.exe not restored' }
    if ((Get-FileHash "$TargetDir\WebView2Loader.dll").Hash -ne $DllHash) { throw 'Old WebView2Loader.dll not restored' }
    Assert-NoUninstallCall $TargetDir
    Assert-CleanStaging $TargetDir
}

$fullSetup = Join-Path $fullStagePath 'Setup-full.exe'
& $nsis /V2 /INPUTCHARSET UTF8 "/DVERSION=$futureVersion" `
    "/DTEST_OUTFILE=$fullSetup" "/DUNKEY=$unSub" "/DRUNKEY=$runSub" `
    "/DDESKLINK=$deskLnk" "/DMENULINK=$menuLnk" "/DAPP_MUTEX=$appMutex" `
    "/DSOURCE_EXE=$fullStagePath\fake-new.exe" "/DSOURCE_DLL=$fullStagePath\new-loader.dll" `
    '/DTEST_HOOKS' packaging/windows.nsi
if ($LASTEXITCODE) { throw 'Failed to build full isolated test installer' }

# Scenario 1: Fresh silent install into an unregistered folder via /D=.
$freshDir = Join-Path $fullStagePath 'fresh-target'
Invoke-FullSetup $fullSetup "/S /NORUN /D=$freshDir"
if (!(Test-Path "$freshDir\TernTTY.exe") -or !(Test-Path "$freshDir\WebView2Loader.dll")) { throw 'Fresh /D= install missing binaries' }
$u = Get-ItemProperty -LiteralPath $unPs
if ($u.InstallLocation -ne $freshDir -or $u.DisplayVersion -ne "$futureVersion" -or $u.UninstallString -ne "`"$freshDir\Uninstall.exe`"") {
    throw "Fresh install Uninstall registry values wrong: $($u | Out-String)"
}
if (Test-Path "$freshDir\launched.txt") { throw 'Fresh install must not auto-launch' }
'Full installer: fresh silent install + uninstall registry fields OK'

# Scenario 2: In-place /S /UPDATE upgrade and /S upgrade of existing install.
$upDir = Join-Path $fullStagePath 'up-silent'
Seed-OldInstall $upDir
Invoke-FullSetup $fullSetup '/S /UPDATE'
if ((Get-FileHash "$upDir\TernTTY.exe").Hash -ne (Get-FileHash "$fullStagePath\fake-new.exe").Hash) { throw 'In-place upgrade did not replace exe' }
if ((Get-FileHash "$upDir\WebView2Loader.dll").Hash -ne (Get-FileHash "$fullStagePath\new-loader.dll").Hash) { throw 'In-place upgrade did not replace dll' }
$u = Get-ItemProperty -LiteralPath $unPs
if ($u.InstallLocation -ne $upDir -or $u.DisplayVersion -ne "$futureVersion") { throw 'Upgrade did not update DisplayVersion/InstallLocation' }
$runVal = (Get-ItemProperty -LiteralPath $runPs -Name TernTTY -ErrorAction SilentlyContinue).TernTTY
if ([string]$runVal -ne '') { throw 'Upgrade added unexpected autostart' }
for ($i = 0; $i -lt 20 -and !(Test-Path "$upDir\launched.txt"); $i++) { Start-Sleep -Milliseconds 100 }
if (!(Test-Path "$upDir\launched.txt")) { throw '/UPDATE did not auto-launch updated app' }
Assert-NoUninstallCall $upDir
Assert-CleanStaging $upDir

Seed-OldInstall $upDir
Invoke-FullSetup $fullSetup '/S /NORUN'
if (Test-Path "$upDir\launched.txt") { throw '/NORUN should suppress launch' }
Invoke-FullSetup $fullSetup '/S'
for ($i = 0; $i -lt 20 -and !(Test-Path "$upDir\launched.txt"); $i++) { Start-Sleep -Milliseconds 100 }
if (!(Test-Path "$upDir\launched.txt")) { throw 'Upgrade /S did not auto-launch updated app' }
Assert-NoUninstallCall $upDir
Assert-CleanStaging $upDir
'Full installer: /S /UPDATE and /S in-place upgrade auto-launch + no uninstall call OK'

# Scenario 3: Failure injection restores exe and dll and leaves no staging dir,
# including when an old fake process is running.
Remove-Item -LiteralPath "$upDir\launched.txt" -Force -ErrorAction SilentlyContinue
$eh = (Get-FileHash "$upDir\TernTTY.exe").Hash
$dh = (Get-FileHash "$upDir\WebView2Loader.dll").Hash
Invoke-FullSetup $fullSetup '/S /FAILSTAGE' 4
Assert-OldIntact $upDir $eh $dh
Invoke-FullSetup $fullSetup '/S /FAILSWAP' 4
Assert-OldIntact $upDir $eh $dh

$runningOld = Start-Process -FilePath "$upDir\TernTTY.exe" -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 1000
if ($runningOld.HasExited) { throw 'Old fake app should stay running' }
Remove-Item -LiteralPath "$upDir\launched.txt" -Force -ErrorAction SilentlyContinue
Invoke-FullSetup $fullSetup '/S /FAILSWAP' 4
if (!$runningOld.HasExited) { throw 'FAILSWAP should have closed the running app after StopInstalledCopies' }
if (Test-Path "$upDir\launched.txt") { throw 'Failed upgrade must not relaunch the app' }
Assert-OldIntact $upDir $eh $dh
'Full installer: /FAILSTAGE and /FAILSWAP restore old exe/dll and clean Rollback OK'

# Scenario 4: Unsaved-work mutex (Local\TernTTY.Work.<pid>) blocks upgrade with exit code 3.
$runningOld = Start-Process -FilePath "$upDir\TernTTY.exe" -WindowStyle Hidden -PassThru
Start-Sleep -Milliseconds 500
$busy = [Threading.Mutex]::new($false, "Local\TernTTY.Work.$($runningOld.Id)")
try {
    Invoke-FullSetup $fullSetup '/S' 3
    if ($runningOld.HasExited) { throw 'Blocked upgrade terminated the old app' }
    Assert-OldIntact $upDir $eh $dh
} finally { $busy.Dispose() }
Stop-Process -InputObject $runningOld -Force -ErrorAction SilentlyContinue
'Full installer: Work.<pid> busy returns exit code 3, keeps old app and files intact OK'

# Scenario 5: Interactive upgrade (no /S) skips Directory, Options and Finish pages,
# preserving Desktop shortcut & Run settings and auto-launching once.
# Runs on a separate invisible Windows desktop so no wizard window ever appears
# on the user's screen. Explicit /AUTOSTART=0 would change settings; without it
# startup/shortcut choices must be preserved.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class HiddenDesktopRunner {
    const uint GENERIC_ALL = 0x10000000;
    const int STARTF_USESHOWWINDOW = 0x00000100;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktopW(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, uint dwFlags, uint dwDesiredAccess, IntPtr lpsa);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment,
        string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    public static int Run(string exe, string args, int timeoutMs) {
        string deskName = "TernTTYTestDesk_" + Guid.NewGuid().ToString("N").Substring(0, 8);
        IntPtr hDesk = CreateDesktopW(deskName, IntPtr.Zero, IntPtr.Zero, 0, GENERIC_ALL, IntPtr.Zero);
        if (hDesk == IntPtr.Zero) throw new Exception("CreateDesktop failed: " + Marshal.GetLastWin32Error());
        IntPtr hProc = IntPtr.Zero, hThread = IntPtr.Zero;
        try {
            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = deskName;
            si.dwFlags = STARTF_USESHOWWINDOW;
            si.wShowWindow = 1; // SW_SHOWNORMAL on the hidden desktop
            PROCESS_INFORMATION pi;
            string cmd = "\"" + exe + "\" " + args;
            if (!CreateProcessW(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT, IntPtr.Zero, null, ref si, out pi))
                throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
            hProc = pi.hProcess;
            hThread = pi.hThread;
            uint wait = WaitForSingleObject(hProc, (uint)timeoutMs);
            if (wait != 0) {
                TerminateProcess(hProc, 1);
                WaitForSingleObject(hProc, 5000);
                throw new TimeoutException("Interactive setup on hidden desktop timed out");
            }
            uint code = 0;
            GetExitCodeProcess(hProc, out code);
            return (int)code;
        } finally {
            if (hThread != IntPtr.Zero) CloseHandle(hThread);
            if (hProc != IntPtr.Zero) CloseHandle(hProc);
            CloseDesktop(hDesk);
        }
    }
}
'@

function Invoke-HiddenInteractive([string]$file, [string]$arguments) {
    return [HiddenDesktopRunner]::Run($file, $arguments, 25000)
}

Seed-OldInstall $upDir
$code = Invoke-HiddenInteractive $fullSetup '/NORUN'
if ($code -ne 0) { throw "Interactive upgrade failed with exit $code" }
if (Test-Path -LiteralPath $deskLnk) { throw 'Interactive upgrade created desktop shortcut even though user had none' }
$runVal = [string](Get-ItemProperty -LiteralPath $runPs -Name TernTTY -ErrorAction SilentlyContinue).TernTTY
if ($runVal -ne '') { throw "Interactive upgrade with /NORUN added startup registration: $runVal" }
# With existing autostart + no desktop shortcut, interactive upgrade must preserve both
Seed-OldInstall $upDir "`"$upDir\TernTTY.exe`" --background"
$code = Invoke-HiddenInteractive $fullSetup '/NORUN'
if ($code -ne 0) { throw "Interactive upgrade (autostart existing) failed with exit $code" }
$runVal = [string](Get-ItemProperty -LiteralPath $runPs -Name TernTTY -ErrorAction SilentlyContinue).TernTTY
if ($runVal -ne "`"$upDir\TernTTY.exe`" --background") { throw "Interactive upgrade changed existing startup registration: $runVal" }
if (Test-Path -LiteralPath $deskLnk) { throw 'Interactive upgrade created desktop shortcut when only autostart existed' }
if ([TernLinkReader]::Target($menuLnk) -ne "$upDir\TernTTY.exe") { throw 'Start menu shortcut missing after interactive upgrade' }
Assert-NoUninstallCall $upDir

# Scenario 5b: Interactive upgrade with existing desktop shortcut keeps it,
# and without /NORUN relaunches automatically once (relaunch already in Section).
Seed-OldInstall $upDir "`"$upDir\TernTTY.exe`" --background"
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($deskLnk)
$sc.TargetPath = "$upDir\TernTTY.exe"
$sc.Save()
$code = Invoke-HiddenInteractive $fullSetup ''
if ($code -ne 0) { throw "Interactive upgrade (shortcut existing) exited $code" }
if ([TernLinkReader]::Target($deskLnk) -ne "$upDir\TernTTY.exe") { throw 'Desktop shortcut lost during interactive upgrade' }
$runVal = [string](Get-ItemProperty -LiteralPath $runPs -Name TernTTY -ErrorAction SilentlyContinue).TernTTY
if ($runVal -ne "`"$upDir\TernTTY.exe`" --background") { throw "Interactive upgrade did not preserve autostart: $runVal" }
'Interactive in-place upgrade (on hidden desktop): skips Directory+Options+Finish, preserves shortcuts/autostart OK'

# Scenario 6: Real release binary payload in non-LAYOUT_TEST installer, run twice
# (first install + two overwrites) verifying only one uninstall registration and
# complete files.
$realSetup = Join-Path $fullStagePath 'Setup-real.exe'
& $nsis /V2 /INPUTCHARSET UTF8 "/DVERSION=$version" `
    "/DTEST_OUTFILE=$realSetup" "/DUNKEY=$unSub" "/DRUNKEY=$runSub" `
    "/DDESKLINK=$deskLnk" "/DMENULINK=$menuLnk" "/DAPP_MUTEX=$appMutex" `
    "/DSOURCE_EXE=$($payload.Exe)" "/DSOURCE_DLL=$($payload.Dll)" packaging/windows.nsi
if ($LASTEXITCODE) { throw 'Failed to build real-payload test installer' }
$realDir = Join-Path $fullStagePath 'real-target'
if (Test-Path -LiteralPath $unPs) { Remove-Item -LiteralPath $unPs -Recurse -Force }
$exeHash = (Get-FileHash -LiteralPath $payload.Exe).Hash
$dllHash = (Get-FileHash -LiteralPath $payload.Dll).Hash
$userExtension = Join-Path $realDir 'extensions\user-local-test.json'
foreach ($pass in 0..2) {
    if ($pass -eq 0) {
        Invoke-FullSetup $realSetup "/S /NORUN /D=$realDir"
        Set-Content -LiteralPath $userExtension -Value '{"example":"user extension"}'
        $userHash = (Get-FileHash -LiteralPath $userExtension).Hash
    } else {
        # Verify each pass overwrites both payload files.
        Copy-Item -LiteralPath "$fullStagePath\fake-old.exe" -Destination "$realDir\TernTTY.exe" -Force
        Copy-Item -LiteralPath "$fullStagePath\old-loader.dll" -Destination "$realDir\WebView2Loader.dll" -Force
        Invoke-FullSetup $realSetup '/S /NORUN'
    }
    if ((Get-FileHash -LiteralPath "$realDir\TernTTY.exe").Hash -ne $exeHash -or
        (Get-FileHash -LiteralPath "$realDir\WebView2Loader.dll").Hash -ne $dllHash) {
        throw "Real payload mismatch in pass $pass"
    }
    if ((Get-FileHash -LiteralPath $userExtension).Hash -ne $userHash) { throw "User extension changed in pass $pass" }
}
$uninstallKeys = @(Get-ChildItem 'HKCU:\Software\TernTTY' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -eq "FullUpgradeTest-$suffix" })
if ($uninstallKeys.Count -ne 1) { throw "Expected exactly 1 uninstall key, found $($uninstallKeys.Count)" }
$u = Get-ItemProperty -LiteralPath $unPs
if ($u.DisplayVersion -ne "$version" -or $u.InstallLocation -ne $realDir -or $u.UninstallString -ne "`"$realDir\Uninstall.exe`"") {
    throw "Real installer registry mismatch: $($u | Out-String)"
}
foreach ($rel in @('WebView2Loader.dll','Uninstall.exe','README.md','LICENSE','NOTICE','extensions\index.json','extensions\docker.tern')) {
    if (!(Test-Path -LiteralPath "$realDir\$rel")) { throw "Missing installed file $rel" }
}
Assert-CleanStaging $realDir
'Real-payload Setup.exe /S run 3 times (1 fresh + 2 overwrites): single registry entry, complete files, no uninstall prompt OK'
$testUninstaller = Join-Path $fullStagePath 'Uninstall-real.exe'
Copy-Item -LiteralPath "$realDir\Uninstall.exe" -Destination $testUninstaller
Invoke-FullSetup $testUninstaller "/S _?=$realDir"
if ((Get-FileHash -LiteralPath $userExtension).Hash -ne $userHash -or
    (Test-Path -LiteralPath "$realDir\extensions\index.json") -or (Test-Path -LiteralPath $unPs)) {
    throw 'Isolated uninstall did not remove built-in extensions and registry state while preserving user extensions'
}
'Isolated uninstall preserved the user extension'
} finally {
    Stop-TestCopies $fullStagePath
    Remove-Item -LiteralPath $unPs -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $runPs -Recurse -Force -ErrorAction SilentlyContinue
    Remove-TestDirectory $fullStagePath
}

'ALL UPGRADE TESTS PASSED'
} finally {
    Remove-TestDirectory $fixtureStagePath
}
