#!/bin/zsh
# Every 10 minutes: re-stamp status.json from eta.json, commit ONLY that file and push to main, so the
# site's "next update" box shows a fresh estimate. Start it in the background while working:
#   zsh tools/site-status/loop.sh
# It stops by itself once eta.json says "idle" (after publishing that once).
HERE=${0:A:h}
REPO=${HERE:h:h}
cd $REPO
while true; do
  what=$(python3 $HERE/publish.py)
  for i in 1 2 3 4 5 6; do
    if git commit -q -o -m "Site status: $what" -- status.json 2>/dev/null; then break; fi
    git diff --quiet -- status.json && break   # nothing changed
    sleep 10
  done
  for i in 1 2 3; do git push -q origin main 2>/dev/null && break; sleep 15; done
  echo "$(date '+%H:%M') published: $what"
  [[ $what == "no update planned" ]] && exit 0
  sleep 600
done
