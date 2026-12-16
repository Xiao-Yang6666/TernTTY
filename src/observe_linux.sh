export LC_ALL=C
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
printf 'TERN_NOW %s\n' "$(date +%s)"
# Only normalized times, source addresses and outcomes leave the host.
if command -v journalctl >/dev/null 2>&1; then
  journalctl --since '24 hours ago' -o short-unix --no-pager -q -n 2000 -u ssh -u sshd 2>/dev/null |
    awk 'NR==1{print "SOURCE journal"} /sshd/ && / (Failed|Accepted) (password|publickey|keyboard-interactive)/ {
      for(i=NF-1;i>=1;i--) if($i=="from"){print "AUTH",int($1),$(i+1),($0~/ Accepted /?"ok":"fail");break}
    } END {if(NR>=2000)print "LIMIT journal"}'
fi
for f in /var/log/auth.log /var/log/secure; do
  if test -f "$f" && test -r "$f"; then
    echo "SOURCE $f"
    tail -n 2000 "$f" | awk -v yr="$(date +%Y)" -v off="$(date +%z)" '
      /sshd/ && / (Failed|Accepted) (password|publickey|keyboard-interactive)/ {
        stamp=$1
        if($1~/^[A-Z][a-z][a-z]$/)stamp=$2"/"$1"/"yr":"$3"@"off
        for(i=NF-1;i>=1;i--)if($i=="from"){print "FILEAUTH",stamp,$(i+1),($0~/ Accepted /?"ok":"fail");break}
      } END{if(NR>=2000)print "LIMIT auth"}'
    break
  fi
done
for f in /var/log/nginx/access.log /var/log/apache2/access.log /var/log/httpd/access_log; do
  if test -f "$f" && test -r "$f"; then
    echo "SOURCE $f"
    tail -n 3000 "$f" | awk -v source="$f" -F'"' '
      {split($1,p," ");split($3,s," ");
        if(p[4]~/^\[/ && s[1]~/^[1-5][0-9][0-9]$/) print "WEB",substr(p[4],2)"@"substr(p[5],1,5),p[1],s[1],source
        else if(NF>0)bad=1
      }END{if(NR>=3000||bad)print "LIMIT",source}'
  fi
done
echo TERN_END
