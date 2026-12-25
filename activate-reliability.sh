#!/bin/sh
set -eu
cd /home/user/collection-pilot
grep -q 'pass 35' reliability-tests-final.txt
grep -q 'fail 0' reliability-tests-final.txt
test "$(systemctl --user show collection-analysis.service -p MainPID --value)" = 0
cp -a reliability-staging-final/bridge-v1/. bridge-v1/
cp -a reliability-staging-final/media-v1/. media-v1/
cp -a reliability-staging-final/web-ui/. web-ui/
cp reliability-source-final.zip reliability-source.zip
python3 - <<'PY'
import json
from pathlib import Path
p=Path('pipeline-config.json');config=json.loads(p.read_text());config['batch_size']=1
config['validation_items']=['douyin:aweme:7692699261738326373','bilibili:2:117166087085795','bilibili:2:114476615532723']
p.write_text(json.dumps(config,indent=2));p.chmod(0o600)
PY
node --input-type=module <<'JS'
import {Bridge} from './bridge-v1/bridge.mjs';
const bridge=new Bridge(process.cwd());
for(const item_id of ['bilibili:2:117166087085795','bilibili:2:114476615532723'])console.log(bridge.requestAnalysis({item_id}));
console.log(bridge.db.prepare('SELECT id,state,attempts,infra_failures,retry_after FROM bridge_jobs WHERE id=?').get('job_313a1cb353a06f7b1b74b0c5'));
bridge.close();
JS
systemctl --user start collection-analysis.timer
systemctl --user start collection-analysis.service --no-block
systemctl --user is-active collection-forms.service collection-sync.timer collection-analysis.timer
