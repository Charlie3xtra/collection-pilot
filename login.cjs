const {chromium}=require('playwright-core');
const http=require('http');
(async()=>{
 const context=await chromium.launchPersistentContext('/home/user/collection-pilot/headless-profile',{executablePath:'/usr/bin/chromium',headless:true,args:['--disable-gpu','--disable-dev-shm-usage'],viewport:{width:1280,height:900},timeout:20000});
 const page=context.pages()[0];
 await page.goto('https://www.bilibili.com',{waitUntil:'domcontentloaded',timeout:45000});
 if(!(await context.cookies('https://www.bilibili.com')).some(c=>c.name==='SESSDATA')) await page.getByText('登录',{exact:true}).first().click();
 const server=http.createServer(async(req,res)=>{try{
  if(req.url==='/screenshot'){const data=await page.screenshot();res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'no-store'});res.end(data);}
  else if(req.url==='/status'){const cookies=await context.cookies('https://www.bilibili.com');res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify({url:page.url(),hasLoginCookie:cookies.some(c=>c.name==='SESSDATA'),text:(await page.locator('body').innerText()).slice(0,2500)}));}
  else{res.writeHead(404);res.end();}
 }catch(e){res.writeHead(500);res.end(e.message);}});
 server.listen(8765,'127.0.0.1',()=>console.log('LOGIN_READY'));
 async function stop(){server.close();await context.close();process.exit(0)}
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
})().catch(e=>{console.error(e.message);process.exit(1)});
