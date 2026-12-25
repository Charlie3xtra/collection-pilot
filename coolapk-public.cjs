// Public read adapter. Token format adapted from the MIT-licensed
// daimiaopeng/coolapk-desktop src-tauri/src/coolapk/auth.rs.
// Upstream license is retained in vendor/coolapk/LICENSE.
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const bcrypt=require('bcryptjs');
process.umask(0o077);
const root=__dirname;
const APP_CODE=2604201;
const APP_ID='com.coolapk.market';
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const md5=value=>crypto.createHash('md5').update(value).digest('hex');
const b64=value=>Buffer.from(value).toString('base64');
const authBlob=Buffer.from(fs.readFileSync(path.join(root,'vendor/coolapk/auth_blob.b64'),'utf8').trim(),'base64');
function guestDevice(){
  const file=path.join(root,'coolapk-guest-device.json');
  if(fs.existsSync(file))return JSON.parse(fs.readFileSync(file)).deviceCode;
  const raw=crypto.randomBytes(8).toString('hex')+'; ; ; ; Xiaomi; Redmi; 23113RKC6C; AQ3A.250226.002; ';
  const deviceCode=b64(raw).split('').reverse().join('').replace(/=/g,'');
  fs.writeFileSync(file,JSON.stringify({deviceCode},null,2));return deviceCode;
}
const device=guestDevice();
function token(){
  const timestamp=Math.floor(Date.now()/1000);
  for(let offset=0;offset<=15;offset++){
    const t=timestamp+offset;
    const index=((t+APP_CODE)%100)*4+128;
    const segment=Buffer.from(authBlob.subarray(index,index+128).toString(),'base64').toString();
    const plain=[APP_ID,segment,md5(device),t,APP_CODE].join('&');
    const password=md5(b64(plain));
    const source=b64(t.toString(16)+'/'+md5(plain)).replace(/=+$/,'').slice(0,22);
    const charIndex=alphabet.indexOf(source.at(-1));
    if(charIndex<0)continue;
    const salt=source.slice(0,-1)+alphabet[(charIndex-5+64)%64];
    try{
      if(bcrypt.decodeBase64(salt,16).length!==16)continue;
      const hash=bcrypt.hashSync(password,'$2y$04$'+salt).replace(/^\$2[ab]\$/,'$2y$');
      return 'v3'+b64(hash).replace(/=+$/,'');
    }catch(error){if(offset===15)throw error;}
  }
  throw new Error('Unable to form application request signature');
}
const allowed=new Set(['/v6/main/init','/v6/user/profile','/v6/collection/list','/v6/collection/detail','/v6/collection/itemlist','/v6/feed/detail','/v6/feed/replyList','/v6/feed/hotReplyList','/v6/favorite/list']);
async function get(endpoint,params={}){
  if(!allowed.has(endpoint))throw new Error('Read endpoint not allowed');
  const url=new URL(endpoint,'https://api.coolapk.com');
  Object.entries(params).forEach(([k,v])=>url.searchParams.set(k,String(v)));
  const response=await fetch(url,{
    method:'GET',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{
      'User-Agent':'Dalvik/2.1.0 (Linux; U; Android 16; 23113RKC6C Build/AQ3A.250226.002) (#Build; Redmi; 23113RKC6C; AQ3A.250226.002; 16) +CoolMarket/16.2.0-2604201-universal',
      'X-App-Token':token(),'X-App-Device':device,'X-Requested-With':'XMLHttpRequest',
      'X-Sdk-Int':'36','X-Sdk-Locale':'zh-CN','X-App-Mode':'universal','X-App-Channel':'coolapk',
      'X-App-Id':APP_ID,'X-App-Version':'16.2.0','X-App-Code':String(APP_CODE),
      'X-Api-Version':'16','X-App-Supported':String(APP_CODE),'X-Dark-Mode':'0',
    },
  });
  if(!response.ok)throw new Error('Public API HTTP '+response.status);
  const data=await response.json();
  if(!Object.hasOwn(data,'data'))throw new Error('Public API returned no data: '+String(data.message||data.code||'unknown response').slice(0,200));
  return data;
}
module.exports={get};
if(require.main===module){
  const [action='probe',id,page='1']=process.argv.slice(2);
  const routes={probe:['/v6/main/init',{}],list:['/v6/collection/list',{uid:id,showDefault:1,page,firstItem:'',lastItem:''}],detail:['/v6/collection/detail',{id}],items:['/v6/collection/itemlist',{id,page,listType:'allFeedType',firstItem:'',lastItem:''}],profile:['/v6/user/profile',{uid:id}]};
  if(!routes[action]||(action!=='probe'&&!/^\d+$/.test(id||''))){console.error('Usage: node coolapk-public.cjs probe|list|detail|items|profile [numeric-id] [page]');process.exitCode=1;}
  else get(...routes[action]).then(data=>{
    fs.writeFileSync(path.join(root,'coolapk-'+action+'-response.json'),JSON.stringify(data,null,2));
    console.log(JSON.stringify({action,endpoint:routes[action][0],authenticated:false,keys:Object.keys(data),status:data.status,code:data.code,error:data.error,message:data.message,dataType:Array.isArray(data.data)?'array':typeof data.data,count:Array.isArray(data.data)?data.data.length:undefined,preview:Array.isArray(data.data)?data.data.map(x=>({id:x.id,entityId:x.entityId,entityType:x.entityType,title:x.title,itemNum:x.itemNum,isOpen:x.isOpen})):undefined}));
  }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
