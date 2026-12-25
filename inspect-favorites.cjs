const {chromium}=require('playwright-core');
const fs=require('fs');
(async()=>{
 const context=await chromium.launchPersistentContext('/home/user/collection-pilot/headless-profile',{executablePath:'/usr/bin/chromium',headless:true,args:['--disable-gpu','--disable-dev-shm-usage'],viewport:{width:1280,height:900},timeout:20000});
 try{
 const cookies=await context.cookies('https://www.bilibili.com');
 console.log('AUTH_METADATA',JSON.stringify(cookies.filter(c=>['SESSDATA','bili_jct','DedeUserID'].includes(c.name)).map(c=>({name:c.name,expires:c.expires>0?new Date(c.expires*1000).toISOString():'session'}))));
 const nav=await (await context.request.get('https://api.bilibili.com/x/web-interface/nav')).json();
 console.log('LOGIN_CHECK',JSON.stringify({code:nav.code,isLogin:nav.data?.isLogin}));
 if(!nav.data?.isLogin)throw new Error('LOGIN_REQUIRED');
 const page=context.pages()[0];
 await page.goto(`https://space.bilibili.com/${nav.data.mid}/favlist`,{waitUntil:'domcontentloaded',timeout:45000});
 await page.getByText('默认收藏夹',{exact:false}).first().waitFor({timeout:20000}).catch(()=>{});
 console.log('FAVORITES_PAGE',page.url(),(await page.locator('body').innerText()).slice(0,7000));
 await page.screenshot({path:'favorites-page.png'});
 const folders=await (await context.request.get(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${nav.data.mid}`)).json();
 console.log('FOLDERS',JSON.stringify(folders));
 fs.writeFileSync('folders.json',JSON.stringify(folders,null,2),{mode:0o600});
 }finally{await context.close();}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
