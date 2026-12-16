$ErrorActionPreference='Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$root=(Get-Location).Path
$version=(Get-Content -Raw tauri.conf.json | ConvertFrom-Json).version
New-Item -ItemType Directory -Force -Path release | Out-Null
$nsis=@("$env:LOCALAPPDATA\tauri\NSIS\makensis.exe","${env:ProgramFiles(x86)}\NSIS\makensis.exe") | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
if(!$nsis){throw 'Install NSIS 3 first'}
$pkg=Join-Path $root "release\TernTTY-$version-Windows-x64-Portable.zip"
$src=Join-Path $root "release\TernTTY-$version-source.zip"
if (!(Test-Path 'target/release/WebView2Loader.dll')) {
    # Cargo uses either crate-hash/out or crate/hash/out. Select the x64 loader only.
    $dll = Get-ChildItem -LiteralPath 'target/release/build' -Recurse -File -Filter 'WebView2Loader.dll' |
        Where-Object { $_.FullName.Replace('\','/') -match '/webview2-com-sys[-/][a-f0-9]+/out/x64/WebView2Loader\.dll$' } |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (!$dll) { throw 'WebView2Loader.dll was not found in the Cargo build output' }
    Copy-Item -LiteralPath $dll.FullName -Destination 'target/release/WebView2Loader.dll'
}
function Set-TernSignature([string]$Path){
    if(!$env:TERN_WINDOWS_CERT_SHA1){return}
    if($env:TERN_WINDOWS_CERT_SHA1 -notmatch '^[a-fA-F0-9]{40}$'){throw 'Invalid code-signing certificate identifier'}
    $signTool=(Get-Command signtool.exe -ErrorAction Stop).Source
    & $signTool sign /sha1 $env:TERN_WINDOWS_CERT_SHA1 /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $Path
    if($LASTEXITCODE){throw 'Authenticode signing failed'}
    & $signTool verify /pa /all $Path
    if($LASTEXITCODE){throw 'Authenticode verification failed'}
}
Set-TernSignature 'target\release\terntty.exe'
& $nsis /V2 /INPUTCHARSET UTF8 "/DVERSION=$version" packaging/windows.nsi
if($LASTEXITCODE){throw "NSIS failed"}
Set-TernSignature "release\TernTTY-$version-Windows-x64-Setup.exe"
function Write-TernArchive([string]$outPath,[string]$prefix,[string[]]$paths){
 $tempFile="$outPath.$([Guid]::NewGuid()).tmp"
 $archive=[IO.Compression.ZipFile]::Open($tempFile,[System.IO.Compression.ZipArchiveMode]::Create)
 try{
   foreach($path in $paths){
    $item=(Get-Item -LiteralPath $path)
    $entry=$prefix+$path.Replace('\','/')
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$item.FullName,$entry) | Out-Null
   }
 } finally {$archive.Dispose()}
 $verify=[IO.Compression.ZipFile]::OpenRead($tempFile)
 try{
   if($verify.Entries.Count -ne $paths.Count){throw 'Wrong entries count'}
   foreach($entry in $verify.Entries){
    $file=$entry.FullName.Substring($prefix.Length)
    $stream=$entry.Open()
    try{$hash=(Get-FileHash -InputStream $stream).Hash}finally{$stream.Dispose()}
    if($hash -ne (Get-FileHash -LiteralPath $file).Hash){throw "Mismatch $file"}
   }
   Write-Output "Verified $($paths.Count) files in $outPath"
 } finally {$verify.Dispose()}
 [System.IO.File]::Move($tempFile,$outPath,$true)
}
$legal=@('LICENSE','NOTICE')
$paths=$legal+@('CONTRIBUTING.md','CHANGELOG.md','SECURITY.md','README.en.md','tests/screenshots.mjs','docs/guide.md','docs/images/home.png','docs/images/workspace.png','docs/images/approval.png','docs/images/dual.png','docs/images/docker.png','.gitignore','README.md','package.json','package-lock.json','Cargo.toml','Cargo.lock','tauri.conf.json','build.mjs','build.rs','icons/terntty.png','capabilities/main.json','ui/themes.json','src/observe_linux.sh','src/docker_logs.py','src/docker_files.py','tests/docker_logs.py','tests/docker_files.py','src/observe_windows.ps1','extensions/README.md','extensions/sakura.json','extensions/uptime.json','extensions/utc.json','tests/extensions.test.mjs','tests/ui.mjs')
$paths+=Get-ChildItem -Path '.\ui\*','.\src\*' -Include '*.rs','*.js','*.css','*.html' -File | ForEach-Object { [IO.Path]::GetRelativePath($root,$_.FullName) }
$extensions=@('extensions/clam.tern','extensions/logs.tern','extensions/overview.tern','extensions/docker.tern','extensions/index.json')
$paths+=@('.gitattributes','src/release.pub')+$extensions
$paths+=@('crates/backup/Cargo.toml','crates/backup/src/lib.rs','.github/workflows/release.yml')
$paths+=Get-ChildItem -Path '.\packaging\*','.\src\backup\*' -Include '*.rs','*.ps1','*.nsi','*.mjs','*.swift','*.sh','*.policy' -File | ForEach-Object { [IO.Path]::GetRelativePath($root,$_.FullName) }
Write-TernArchive $src "TernTTY-$version/" $paths

$stage=New-Item -ItemType Directory -Path ("target\portable-"+[Guid]::NewGuid())
$portable=New-Item -ItemType Directory -Path "$stage\TernTTY"
New-Item -ItemType Directory -Path "$portable\portable-data","$portable\extensions" | Out-Null
New-Item -ItemType File -Path "$portable\portable-data\.keep" | Out-Null
Copy-Item target\release\terntty.exe -Destination "$portable\TernTTY.exe"
Copy-Item target\release\WebView2Loader.dll,README.md,LICENSE,NOTICE -Destination $portable
$catalog=$extensions+@('extensions/README.md','extensions/sakura.json','extensions/uptime.json','extensions/utc.json')
Copy-Item -LiteralPath $catalog -Destination "$portable\extensions"
Push-Location -LiteralPath $stage
try{
$files=@('TernTTY/LICENSE','TernTTY/NOTICE','TernTTY/TernTTY.exe','TernTTY/WebView2Loader.dll','TernTTY/README.md','TernTTY/portable-data/.keep')
Write-TernArchive $pkg '' ($files+@($catalog|ForEach-Object {"TernTTY/$_"}))
}finally{Pop-Location}
Get-FileHash -Path "release\TernTTY-$version-*.zip","release\TernTTY-$version-Windows-x64-Setup.exe" | Format-Table -AutoSize
