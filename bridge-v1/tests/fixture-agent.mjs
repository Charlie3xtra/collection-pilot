// Test fixture only. Never run this against the real collection queue.
import fs from 'node:fs';
import path from 'node:path';
const job=JSON.parse(fs.readFileSync(process.argv[2]));
if(!job.item.id.startsWith('bilibili:test:'))throw new Error('Fixture agent only accepts synthetic test IDs');
const sources=process.argv[4]==='--repair-fixture'?[{id:'original',kind:'original',uri:job.item.url,quote:fs.existsSync(path.join(path.dirname(process.argv[2]),'validation-feedback.json'))?job.item.title:'INVALID QUOTE',retrieved_at:'2026-01-01T00:00:00Z'}]:[];
fs.writeFileSync(process.argv[3],JSON.stringify({protocol_version:'1.0',job_id:job.job_id,status:'insufficient_evidence',summary:'自动化测试占位结果，不是真实 AI 分析。',categories:[],tags:[],entities:[],sources,unknowns:['测试程序不读取内容'],agent:{name:'fixture-only'}}));
