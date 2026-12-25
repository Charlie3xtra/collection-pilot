import {quotaPlan} from './agy-quota.mjs';
const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
try{console.log(JSON.stringify(await quotaPlan(args.root,{preferred:args.model})));}
catch{console.log(JSON.stringify({ready:false,kind:'executor',retry_at:new Date(Date.now()+600000).toISOString()}));}
