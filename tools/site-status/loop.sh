#!/bin/zsh
# Every 10 minutes: publish eta.json's forecast to the site-status branch, so the site's "next update" box
# shows a fresh estimate. Start it in the background while working:
#   zsh tools/site-status/loop.sh
# It stops by itself once eta.json says "idle" (after publishing that once).
HERE=${0:A:h}
while true; do
  if what=$(python3 $HERE/publish.py 2>&1); then
    echo "$(date '+%H:%M') published: $what"
    [[ $what == "no update planned" ]] && exit 0
  else
    echo "$(date '+%H:%M') not published: $what"
  fi
  sleep 600
done
