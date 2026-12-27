function Get-TernReleaseVersion([string]$Root) {
    $version = (Get-Content -LiteralPath (Join-Path $Root 'tauri.conf.json') -Raw | ConvertFrom-Json).version
    if ($version -isnot [string] -or $version -cnotmatch '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z') {
        throw 'tauri.conf.json must specify a three-part numeric version'
    }
    return [version]$version
}

function Get-TernWindowsPayload([string]$Root) {
    $target = $env:CARGO_TARGET_DIR
    if (!$target) { $target = Join-Path $Root 'target' }
    $target = (Resolve-Path -LiteralPath $target).Path
    $release = Join-Path $target 'release'
    $exe = (Get-Item -LiteralPath (Join-Path $release 'terntty.exe')).FullName
    # Cargo uses either crate-hash/out or crate/hash/out. Select the x64 loader only.
    $build = Join-Path $release 'build'
    $dll = Get-ChildItem -LiteralPath $build -Recurse -File -Filter 'WebView2Loader.dll' |
        Where-Object { $_.FullName.Replace('\','/') -match '/webview2-com-sys[-/][a-f0-9]+/out/x64/WebView2Loader\.dll$' } |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (!$dll) { throw "x64 WebView2Loader.dll was not found in $build" }
    return @{ Target = $target; Exe = $exe; Dll = $dll.FullName }
}

# The upgrade suite dot-sources the input resolution functions.
if ($MyInvocation.InvocationName -eq '.') { return }

$ErrorActionPreference='Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
$root=(Get-Location).Path
$version=Get-TernReleaseVersion $root
$payload=Get-TernWindowsPayload $root
$catalog=@('extensions/clam.tern','extensions/logs.tern','extensions/overview.tern','extensions/docker.tern','extensions/index.json','extensions/README.md','extensions/sakura.json','extensions/uptime.json','extensions/utc.json')
$nsi=Get-Content -LiteralPath 'packaging/windows.nsi' -Raw -Encoding UTF8
$nsiCatalog=@([regex]::Matches($nsi,'(?m)^\s*!insertmacro \$\{action\} "([^"]+)"\s*$') |
    ForEach-Object { 'extensions/' + $_.Groups[1].Value })
if (!$nsiCatalog.Count -or (Compare-Object $catalog $nsiCatalog -CaseSensitive)) {
    throw 'NSIS built-in extension list differs from the portable and source package list'
}
New-Item -ItemType Directory -Force -Path release | Out-Null
$nsis=@("$env:LOCALAPPDATA\tauri\NSIS\makensis.exe","${env:ProgramFiles(x86)}\NSIS\makensis.exe") | Where-Object {Test-Path -LiteralPath $_} | Select-Object -First 1
if(!$nsis){throw 'Install NSIS 3 first'}
$pkg=Join-Path $root "release\TernTTY-$version-Windows-x64-Portable.zip"
$src=Join-Path $root "release\TernTTY-$version-source.zip"
function Set-TernSignature([string]$Path){
    if(!$env:TERN_WINDOWS_CERT_SHA1){return}
    if($env:TERN_WINDOWS_CERT_SHA1 -notmatch '^[a-fA-F0-9]{40}$'){throw 'Invalid code-signing certificate identifier'}
    $signTool=(Get-Command signtool.exe -ErrorAction Stop).Source
    & $signTool sign /sha1 $env:TERN_WINDOWS_CERT_SHA1 /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $Path
    if($LASTEXITCODE){throw 'Authenticode signing failed'}
    & $signTool verify /pa /all $Path
    if($LASTEXITCODE){throw 'Authenticode verification failed'}
}
Set-TernSignature $payload.Exe
& $nsis /V2 /INPUTCHARSET UTF8 "/DVERSION=$version" "/DSOURCE_EXE=$($payload.Exe)" "/DSOURCE_DLL=$($payload.Dll)" packaging/windows.nsi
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
$paths=$legal+@('CONTRIBUTING.md','CHANGELOG.md','SECURITY.md','README.en.md','tests/screenshots.mjs','docs/guide.md','docs/images/home.png','docs/images/workspace.png','docs/images/approval.png','docs/images/dual.png','docs/images/docker.png','.gitignore','README.md','package.json','package-lock.json','Cargo.toml','Cargo.lock','tauri.conf.json','build.mjs','build.rs','icons/terntty.png','capabilities/main.json','ui/themes.json','src/observe_linux.sh','src/docker_logs.py','src/docker_files.py','tests/docker_logs.py','tests/docker_files.py','src/observe_windows.ps1','tests/extensions.test.mjs','tests/ui.mjs')
$paths+=Get-ChildItem -Path '.\ui\*','.\src\*' -Include '*.rs','*.js','*.css','*.html' -File | ForEach-Object { [IO.Path]::GetRelativePath($root,$_.FullName) }
$paths+=@('.gitattributes','src/release.pub')+$catalog
$paths+=@('crates/backup/Cargo.toml','crates/backup/src/lib.rs','.github/workflows/release.yml','.github/workflows/ci.yml','tests/term-selection.mjs','tests/release.test.mjs')
$paths+=Get-ChildItem -Path '.\packaging\*','.\src\backup\*' -Include '*.rs','*.ps1','*.nsi','*.mjs','*.swift','*.sh','*.policy' -File | ForEach-Object { [IO.Path]::GetRelativePath($root,$_.FullName) }
$sourceEntries=$paths -replace '\\','/'
foreach ($required in 'packaging/check-release.mjs','src/approval_notify.rs','ui/term-coords.js','ui/mcp-access.css') {
    if ($sourceEntries -cnotcontains $required) { throw "Missing from source archive: $required" }
}
Write-TernArchive $src "TernTTY-$version/" $paths

$stage=New-Item -ItemType Directory -Path (Join-Path $payload.Target ("portable-"+[Guid]::NewGuid()))
$portable=New-Item -ItemType Directory -Path "$stage\TernTTY"
New-Item -ItemType Directory -Path "$portable\portable-data","$portable\extensions" | Out-Null
New-Item -ItemType File -Path "$portable\portable-data\.keep" | Out-Null
Copy-Item -LiteralPath $payload.Exe -Destination "$portable\TernTTY.exe"
Copy-Item -LiteralPath $payload.Dll,'README.md','LICENSE','NOTICE' -Destination $portable
Copy-Item -LiteralPath $catalog -Destination "$portable\extensions"
Push-Location -LiteralPath $stage
try{
$files=@('TernTTY/LICENSE','TernTTY/NOTICE','TernTTY/TernTTY.exe','TernTTY/WebView2Loader.dll','TernTTY/README.md','TernTTY/portable-data/.keep')
Write-TernArchive $pkg '' ($files+@($catalog|ForEach-Object {"TernTTY/$_"}))
}finally{Pop-Location}
Get-FileHash -Path "release\TernTTY-$version-*.zip","release\TernTTY-$version-Windows-x64-Setup.exe" | Format-Table -AutoSize
