import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const base=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const root=path.resolve(process.env.COLLECTION_BRIDGE_ROOT||base);
if(root!==base&&!root.startsWith(base+path.sep))throw Error('MCP data root must stay inside the collection installation');
process.env.COLLECTION_BRIDGE_ROOT=root;
await import(pathToFileURL(path.join(root,'bridge-v1/mcp.mjs')).href);
