# Set the site's "next update" forecast and publish it right away (commits and pushes ONLY status.json).
#   python3 tools/site-status/set.py 40 "Just shipped: ... Working on now: ..."
#   python3 tools/site-status/set.py idle "All caught up."
#   python3 tools/site-status/set.py 40 "..." --no-push      (write files only)
import json, os, sys, datetime, subprocess
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
when, message = sys.argv[1], sys.argv[2]
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
if when == 'idle':
    e = {'eta': None, 'state': 'idle', 'message': message}
else:
    eta = now + datetime.timedelta(minutes=float(when))
    e = {'eta': eta.isoformat().replace('+00:00', 'Z'), 'state': 'working', 'message': message}
json.dump(e, open(os.path.join(HERE, 'eta.json'), 'w'), indent=1, ensure_ascii=False)
what = subprocess.run([sys.executable, os.path.join(HERE, 'publish.py')], capture_output=True, text=True, check=True).stdout.strip()
if '--no-push' not in sys.argv:
    git = lambda *a: subprocess.run(['git', '-C', REPO, *a], capture_output=True, text=True)
    r = git('commit', '-q', '-o', '-m', f'Site status: {what}', '--', 'status.json')
    if r.returncode == 0:
        git('push', '-q', 'origin', 'main')
print(what)
