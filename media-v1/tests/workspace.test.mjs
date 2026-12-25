import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {agentWorkspace} from '../agent-workspace.mjs';
import {investigationPrompt} from '../agent-prompt.mjs';

test('independent validation and production roots never share MCP data roots',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'collection-workspace-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 for(const name of ['production','validation']){
  const data=path.join(root,name),cwd=agentWorkspace(data);
  const conf=JSON.parse(fs.readFileSync(path.join(cwd,'.agents/mcp_config.json')));
  assert.equal(conf.mcpServers['collection-bridge'].env.COLLECTION_BRIDGE_ROOT,data);
  assert.equal(conf.mcpServers['collection-bridge'].env.COLLECTION_BRIDGE_READ_ONLY,'1');
  assert.equal(conf.mcpServers['collection-bridge'].args[0],path.join(data,'bridge-v1/mcp.mjs'));
  assert.equal(agentWorkspace(data),cwd);
 }
});

test('investigation prompt preserves input and requires field answers and real research',()=>{
 const prompt=investigationPrompt({item:{id:'bilibili:test',title:'TEST'},sources:[]},'PROTOCOL');
 assert.match(prompt,/collection_research/);assert.match(prompt,/partial_usable/);
 assert.match(prompt,/source_ids/);assert.match(prompt,/required:true/);
 assert.match(prompt,/bilibili:test/);assert.match(prompt,/Android抖音AI由用户暂缓/);
});
