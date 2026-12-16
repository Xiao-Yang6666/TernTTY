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
$dir=(New-Item -ItemType Directory -Path "$stage\中文 install test").FullName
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
'@ | rustc - -o "$exe"
if ($LASTEXITCODE){throw "fixture failed"}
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
    $p=Start-Process -FilePath "$pwd\target\layout-test.exe" -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
    "Test exit $($p.ExitCode), stopped=$($owner.HasExited), bystander alive=$(!$bystander.HasExited), version=$((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
    if ($p.ExitCode -ne 0 -or !$owner.HasExited -or $bystander.HasExited -or (Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash target/release/terntty.exe).Hash){throw 'upgrade test failed'}
    "Child exited=$($child.HasExited); peer still alive=$(!$peer.HasExited)"
    if(!$child.HasExited -or $peer.HasExited){throw 'Child process check failed'}
    $portable=New-Item -ItemType Directory -Path "$other\portable-data"
    $p=Start-Process -FilePath "$pwd\target\layout-test.exe" -ArgumentList '/S',"/D=$other" -WindowStyle Hidden -PassThru -Wait
    "Portable protection exit $($p.ExitCode), still running=$(!$bystander.HasExited)"
    if ($p.ExitCode -eq 0 -or $bystander.HasExited){throw 'portable protection failed'}
} finally {
    foreach($x in @($owner,$bystander,$child,$peer)){if ($x -and !$x.HasExited) {Stop-Process -InputObject $x -Force}}
    Remove-Item -LiteralPath $key
}
