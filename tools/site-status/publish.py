# Writes status.json (served next to index.html) from eta.json, stamping the current time.
#   python3 tools/site-status/publish.py            -> prints e.g. "next update ~35 min"
# eta.json: {"eta": ISO time, "state": "working" | "idle", "message": "..."} - not committed;
# set it with set.py.
import json, os, datetime
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
src, dst = os.path.join(HERE, 'eta.json'), os.path.join(REPO, 'status.json')
e = json.load(open(src)) if os.path.exists(src) else json.load(open(dst))
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
out = {'updated': now.isoformat().replace('+00:00', 'Z'), 'eta': e.get('eta'),
       'state': e.get('state', 'working'), 'message': e.get('message', '')}
with open(dst, 'w') as f:
    json.dump(out, f, indent=1, ensure_ascii=False)
    f.write('\n')
if out['eta'] and out['state'] != 'idle':
    left = (datetime.datetime.fromisoformat(out['eta'].replace('Z', '+00:00')) - now).total_seconds() / 60
    print(f"next update ~{max(0, round(left))} min")
else:
    print('no update planned')
