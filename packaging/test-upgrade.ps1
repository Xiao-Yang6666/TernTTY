# Run after packaging/windows.ps1. The test build uses an isolated HKCU key
# and skips all production shortcuts, registry writes and mutex handling.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$nsis = @("$env:LOCALAPPDATA\tauri\NSIS\makensis.exe","$([Environment]::GetFolderPath('ProgramFilesX86'))\NSIS\makensis.exe") |
    Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$nsis) { throw 'Install NSIS 3 first' }
& $nsis /V2 /INPUTCHARSET UTF8 /DLAYOUT_TEST packaging/windows.nsi
if ($LASTEXITCODE) { throw 'Failed to build test installer' }
$owner = $bystander = $child = $peer = $null
$key='HKCU:\Software\TernTTY\InstallerLayoutTest'
if(Test-Path -LiteralPath $key){ throw 'Layout test key in use' }
$stage=New-Item -ItemType Directory -Path ("target\test-nsis-"+[Guid]::NewGuid())
$dir=(New-Item -ItemType Directory -Path "$stage\中文 🧪 install test").FullName
$other=(New-Item -ItemType Directory -Path "$stage\other").FullName
$exe=Join-Path $dir 'TernTTY.exe'
# These fixtures only wait. No terminal, SSH connection or user data is involved.
@'
fn main() {
       let me = std::env::current_exe().unwrap();
       if me.file_stem().unwrap() == "TernTTY" {
           let mut child = std::process::Command::new(me.with_file_name("ssh.exe")).spawn().unwrap();
           let _ = child.wait();
       } else {
           std::thread::sleep(std::time::Duration::from_secs(60));
       }
}
'@ | rustc - -o "$stage\fixture.exe"
if ($LASTEXITCODE){throw "fixture failed"}
Copy-Item -LiteralPath "$stage\fixture.exe" -Destination $exe
Copy-Item -LiteralPath $exe -Destination $other
Copy-Item -LiteralPath $exe -Destination "$dir\ssh.exe"
Copy-Item -LiteralPath $exe -Destination "$other\ssh.exe"
try{
    New-Item -Path $key -Force | Out-Null
    New-ItemProperty -LiteralPath $key -Name InstallLocation -Value $dir | Out-Null
    $owner=Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
    $bystander=Start-Process -FilePath "$other\TernTTY.exe" -WindowStyle Hidden -PassThru
    Start-Sleep -Milliseconds 500
    if ($owner.HasExited -or $bystander.HasExited){throw 'fixture did not start'}
    for($i=0;$i -lt 20;$i++){
        $a=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($owner.Id) AND Name='ssh.exe'"
        $b=Get-CimInstance Win32_Process -Filter "ParentProcessId=$($bystander.Id) AND Name='ssh.exe'"
        if($a -and $b){break}
        Start-Sleep -Milliseconds 250
    }
    if ($a.ExecutablePath -ne "$dir\ssh.exe" -or $b.ExecutablePath -ne "$other\ssh.exe"){throw "Unexpected child $($a.ExecutablePath) or $($b.ExecutablePath)"}
    $child=Get-Process -Id $a.ProcessId
    $peer=Get-Process -Id $b.ProcessId
    $busy=[Threading.Mutex]::new($false,"Local\TernTTY.Work.$($owner.Id)")
    function Invoke-LayoutTest([string]$options,[int]$expected=0){
        $result=Start-Process -FilePath "$pwd\target\layout-test.exe" -ArgumentList "/S $options" -WindowStyle Hidden -PassThru -Wait
        if($result.ExitCode -ne $expected){throw "Installer $options returned $($result.ExitCode), expected $expected"}
    }
    Invoke-LayoutTest '/FAILSTAGE' 4
    if($owner.HasExited){throw 'Failed staging interrupted the old application'}
    try {Invoke-LayoutTest '' 3}finally{$busy.Dispose()}
    if($owner.HasExited){throw 'Blocked upgrade interrupted running work'}
    $p=Start-Process -FilePath "$pwd\target\layout-test.exe" -ArgumentList '/S','/DESKTOP=1','/AUTOSTART=1' -WindowStyle Hidden -PassThru -Wait
    "Test exit $($p.ExitCode), stopped=$($owner.HasExited), bystander alive=$(!$bystander.HasExited), version=$((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
    if ($p.ExitCode -ne 0 -or !$owner.HasExited -or $bystander.HasExited -or (Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash target/release/terntty.exe).Hash){throw 'upgrade test failed'}
    "Child exited=$($child.HasExited); peer still alive=$(!$peer.HasExited)"
    if(!$child.HasExited -or $peer.HasExited){throw 'Child process check failed'}
    # WScript.Shell silently returns an empty target if the link path cannot
    # round-trip through the runner's ANSI code page. Load and read in UTF-16.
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
    Invoke-LayoutTest '/UPDATE'
    Test-LayoutOptions $true $expected
    Invoke-LayoutTest '/DESKTOP=0 /AUTOSTART=0'
    Invoke-LayoutTest '/UPDATE'
    Test-LayoutOptions $false ''
    Set-ItemProperty -LiteralPath $key -Name TernTTY -Value 'other'
    Invoke-LayoutTest '/AUTOSTART=1'
    Test-LayoutOptions $false 'other'
    $hash=(Get-FileHash -LiteralPath $exe).Hash
    Invoke-LayoutTest '/FAILSWAP' 4
    if((Get-FileHash -LiteralPath $exe).Hash -ne $hash){throw 'Rollback failed'}
    'Busy check, shortcuts, preferences, unrelated startup and rollback passed'
    Remove-ItemProperty -LiteralPath $key -Name TernTTY
    Remove-ItemProperty -LiteralPath $key -Name InstallLocation
    $fresh=Join-Path $stage 'Fresh setup'
    Invoke-LayoutTest "/D=$fresh"
    if(!(Test-Path -LiteralPath "$fresh\Desktop.lnk") -or !(Test-Path -LiteralPath "$fresh\Menu.lnk") -or (Get-ItemProperty -LiteralPath $key).TernTTY){throw "First install defaults failed"}
    'First install defaults passed'
    $baseline=Join-Path $pwd 'release\TernTTY-0.6.5-Windows-x64-Portable.zip'
    if(Test-Path -LiteralPath $baseline){
        $archive=[IO.Compression.ZipFile]::OpenRead($baseline)
        try{
            [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry('TernTTY/TernTTY.exe'),"$fresh\TernTTY.exe",$true)
        } finally {$archive.Dispose()}
        $old=(Get-Item -LiteralPath "$fresh\TernTTY.exe").VersionInfo.ProductVersion
        if($old -notlike '0.6.5*'){throw 'Invalid upgrade baseline'}
        Invoke-LayoutTest '/UPDATE'
        if((Get-FileHash -LiteralPath "$fresh\TernTTY.exe").Hash -ne (Get-FileHash target/release/terntty.exe).Hash){throw '0.6.5 upgrade failed'}
        if([TernLinkReader]::Target("$fresh\Desktop.lnk") -ne "$fresh\TernTTY.exe"){throw 'Desktop shortcut lost during upgrade'}
        'Previous 0.6.5 executable replaced in isolated directory'
    }
    $portable=New-Item -ItemType Directory -Path "$other\portable-data"
    $p=Start-Process -FilePath "$pwd\target\layout-test.exe" -ArgumentList '/S',"/D=$other" -WindowStyle Hidden -PassThru -Wait
    "Portable protection exit $($p.ExitCode), still running=$(!$bystander.HasExited)"
    if ($p.ExitCode -eq 0 -or $bystander.HasExited){throw 'portable protection failed'}
} finally {
    foreach($x in @($owner,$bystander,$child,$peer)){if ($x -and !$x.HasExited) {Stop-Process -InputObject $x -Force}}
    Remove-Item -LiteralPath $key
}
