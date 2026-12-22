# Publishes the site's "next update" forecast: stamps eta.json with the current time and commits it as status.json
# on the site-status branch. Your checkout, index and main are never touched.
#   python3 tools/site-status/publish.py            -> prints e.g. "next update ~35 min"
#   python3 tools/site-status/publish.py --no-push  -> prints it without publishing
# eta.json: {"eta": ISO time, "state": "working" | "idle", "message": "..."} - not committed;
# set it with set.py.
import json, os, sys, datetime, subprocess
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
BRANCH = 'refs/heads/site-status'


def git(*args, stdin=None, check=True):
    r = subprocess.run(['git', '-C', REPO, *args], input=stdin, capture_output=True, text=True)
    if check and r.returncode:
        raise RuntimeError(f'git {args[0]}: {r.stderr.strip()}')
    return r.stdout.strip() if r.returncode == 0 else ''


def publish(text, what):
    for attempt in range(3):
        line = git('ls-remote', 'origin', BRANCH)
        parent = line.split()[0] if line else None
        if parent:
            git('fetch', '-q', 'origin', BRANCH)
        blob = git('hash-object', '-w', '--stdin', stdin=text)
        tree = git('mktree', stdin=f'100644 blob {blob}\tstatus.json\n')
        commit = git('commit-tree', tree, *(['-p', parent] if parent else []), '-m', f'Site status: {what}')
        try:
            return git('push', '-q', 'origin', f'{commit}:{BRANCH}')
        except RuntimeError:
            if attempt == 2:
                raise


src, last = os.path.join(HERE, 'eta.json'), os.path.join(REPO, 'status.json')
e = json.load(open(src if os.path.exists(src) else last))
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
out = {'updated': now.isoformat().replace('+00:00', 'Z'), 'eta': e.get('eta'),
       'state': e.get('state', 'working'), 'message': e.get('message', '')}
if out['eta'] and out['state'] != 'idle':
    left = (datetime.datetime.fromisoformat(out['eta'].replace('Z', '+00:00')) - now).total_seconds() / 60
    what = f"next update ~{max(0, round(left))} min"
else:
    what = 'no update planned'
if '--no-push' not in sys.argv:
    publish(json.dumps(out, indent=1, ensure_ascii=False) + '\n', what)
print(what)
