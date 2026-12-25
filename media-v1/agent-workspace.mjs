import fs from 'node:fs';
import path from 'node:path';

// Each data root owns its MCP configuration. Validation cannot accidentally
// read or update the production queue through a shared workspace config.
export function agentWorkspace(root){
  const workspace=path.join(path.resolve(root),'agent-workspace');
  fs.mkdirSync(path.join(workspace,'.agents'),{recursive:true,mode:0o700});
  const configuration={mcpServers:{'collection-bridge':{command:process.execPath,args:[path.join(path.resolve(root),'bridge-v1/mcp.mjs')],env:{COLLECTION_BRIDGE_ROOT:path.resolve(root),COLLECTION_BRIDGE_READ_ONLY:'1',NODE_USE_ENV_PROXY:'1'}}}};
  const target=path.join(workspace,'.agents/mcp_config.json');
  const text=JSON.stringify(configuration,null,2);let old;try{old=fs.readFileSync(target,'utf8');}catch{}
  if(old!==text)fs.writeFileSync(target,text,{mode:0o600});
  return workspace;
}
