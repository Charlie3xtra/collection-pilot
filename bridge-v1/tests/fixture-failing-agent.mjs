// Synthetic queue tests only.
import fs from 'node:fs';
const job=JSON.parse(fs.readFileSync(process.argv[2]));
if(!job.item.id.startsWith('bilibili:test:'))throw new Error('Fixture only');
fs.appendFileSync(process.argv[3],'call\n');
fs.writeFileSync(process.env.COLLECTION_AGENT_ERROR_FILE,JSON.stringify({kind:'quota',retry_at:new Date(Date.now()+3600000).toISOString()}));
process.exitCode=1;
