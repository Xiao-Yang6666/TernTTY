$ErrorActionPreference='Stop'
$since=(Get-Date).AddHours(-24)
'TERN_NOW '+[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
try{'SERVICE '+(Get-Service -Name WinDefend).Status}catch{}
function Read-TernEvents($name,$label,$ids) {
  try {
    if(!(Get-WinEvent -ListLog $name).IsEnabled){return}
    $filter=@{LogName=$name;StartTime=$since}
    if($ids){$filter.Id=$ids}
    try{$events=@(Get-WinEvent -FilterHashtable $filter -MaxEvents 2000)}
    catch{if($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*'){$events=@()}else{throw}}
    $lines=foreach($e in $events) {
      $stamp=([DateTimeOffset]$e.TimeCreated).ToUnixTimeSeconds()
      if($label -eq 'Defender'){"THREAT $stamp"; continue}
      if($label -eq 'OpenSSH'){
        if($e.Message -match '(Failed|Accepted) (?:password|publickey|keyboard-interactive).* from ([a-fA-F0-9:.]+) '){
          $kind=if($Matches[1] -eq 'Accepted'){'ok'}else{'fail'}
          "AUTH $stamp $($Matches[2]) $kind"
        }
        continue
      }
      $fields=@{}
      foreach($f in ([xml]$e.ToXml()).Event.EventData.Data){$fields[$f.Name]=$f.'#text'}
      $ip=$fields['IpAddress']
      if($ip -and $ip -ne '-' -and $fields['LogonType'] -in @('3','10')){
        $kind=if($e.Id -eq 4625){'fail'}else{'ok'}
        "WIN $stamp $ip $kind"
      }
    }
    "SOURCE $label"
    if($events.Count -eq 2000){"LIMIT $label"}
    $lines
  } catch {"MISSING $label"}
}
Read-TernEvents 'OpenSSH/Operational' 'OpenSSH' $null
Read-TernEvents 'Security' 'Windows' @(4624,4625)
Read-TernEvents 'Microsoft-Windows-Windows Defender/Operational' 'Defender' @(1116)
try{
  $sites=@(Get-ChildItem "$env:SystemDrive\inetpub\logs\LogFiles" -Directory -Filter 'W3SVC*')
  if($sites.Count -gt 4){'LIMIT IIS'}
  foreach($site in ($sites|Select-Object -First 4)){
    if($site.Name -notmatch '^W3SVC\d+$'){continue}
    $file=Get-ChildItem $site.FullName -File -Filter '*.log' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if(!$file){continue}
    $columns=Get-Content -LiteralPath $file.FullName -TotalCount 12 | Where-Object {$_ -like '#Fields:*'} | Select-Object -Last 1
    if(!$columns){'LIMIT IIS';continue}
    $keys=$columns.Substring(8).Trim() -split '\s+'
    $di=[Array]::IndexOf($keys,'date');$ti=[Array]::IndexOf($keys,'time')
    $ii=[Array]::IndexOf($keys,'c-ip');$si=[Array]::IndexOf($keys,'sc-status')
    if(@($di,$ti,$ii,$si) -contains -1){'LIMIT IIS';continue}
    $rows=@(Get-Content -LiteralPath $file.FullName -Tail 1500)
    "SOURCE $($site.Name)"
    if($rows.Count -ge 1500){'LIMIT IIS'}
    foreach($row in $rows){
      if($row.StartsWith('#')){continue}
      $cols=$row -split '\s+'
      if($cols.Count -ne $keys.Count){'LIMIT IIS';break}
      "WEB $($cols[$di])T$($cols[$ti])Z $($cols[$ii]) $($cols[$si]) $($site.Name)"
    }
  }
}catch{'LIMIT IIS'}
'TERN_END'
