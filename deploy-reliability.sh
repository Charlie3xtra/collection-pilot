#!/bin/sh
set -eu
cd /home/user/collection-pilot
if [ "$(systemctl --user show collection-analysis.service -p MainPID --value)" != 0 ]; then
  echo 'Analysis still active; leave it intact and deploy later.' >&2
  exit 24
fi
systemctl --user stop collection-analysis.timer
python3 -c 'import zipfile;zipfile.ZipFile("reliability-source.zip").extractall("reliability-staging")'
node --test reliability-staging/bridge-v1/tests/*.test.mjs reliability-staging/web-ui/tests/*.test.mjs reliability-staging/media-v1/tests/*.test.mjs > reliability-tests.txt 2>&1
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="/home/user/collection-pilot/backups/before-reliability-$stamp"
mkdir -p "$backup"
cp -a bridge-v1 media-v1 web-ui analysis-worker.json pipeline-config.json "$backup/"
if [ -f agent-health.json ]; then cp agent-health.json "$backup/"; fi
python3 - "$backup" <<'PY'
import sqlite3,sys
from pathlib import Path
with sqlite3.connect('collections.sqlite') as source, sqlite3.connect(Path(sys.argv[1])/'collections.sqlite') as target:
    source.backup(target)
PY
cp -a reliability-staging/bridge-v1/. bridge-v1/
cp -a reliability-staging/media-v1/. media-v1/
cp -a reliability-staging/web-ui/. web-ui/
python3 - <<'PY'
import json,os
from pathlib import Path
root='/home/user/collection-pilot'
p=Path('analysis-worker.json');cfg=json.loads(p.read_text())
cfg['preflight_argv']=['/usr/bin/node',root+'/media-v1/agy-status.mjs','--root',root,'--model','gemini-3.8-flash-low']
p.write_text(json.dumps(cfg,ensure_ascii=False,indent=2));p.chmod(0o600)
p=Path('agent-models.json');p.write_text(json.dumps({'models':['gemini-3.8-flash-low','gemini-3.8-flash-medium','claude-sonnet-4-6']},indent=2));p.chmod(0o600)
p=Path('pipeline-config.json');cfg=json.loads(p.read_text());cfg['batch_size']=1;p.write_text(json.dumps(cfg,ensure_ascii=False,indent=2));p.chmod(0o600)
PY
node bridge-v1/cli.mjs status > reliability-deploy-status.json
systemctl --user restart collection-forms.service
node media-v1/agy-status.mjs --root /home/user/collection-pilot > reliability-quota-plan.json
echo "DEPLOYED backup=$backup"
tail -9 reliability-tests.txt
cat reliability-quota-plan.json
