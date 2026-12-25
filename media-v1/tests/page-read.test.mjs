import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyPage} from '../page-read.mjs';

test('HTTP200 padded verification pages remain restricted without a text length exemption',()=>{
 for(const html of ['<title>Just a moment...</title><main>Checking your browser '+('padding '.repeat(300))+'</main>','<title>携程旅行 - 安全验证</title><main>请完成验证 '+('填充 '.repeat(500))+'</main>','<h1>请完成拼图验证</h1><form action="/captcha/check">请完成人机验证</form>'+('text '.repeat(200))])assert.equal(classifyPage({html,status:200}).state,'restricted');
 assert.equal(classifyPage({html:'<article>A public body with enough text to read.</article>',status:403}).state,'restricted');
});

test('an actual article about captcha systems is readable instead of being blocked by a keyword',()=>{
 const html='<title>How CAPTCHA and security verification work</title><article><h1>Captcha systems</h1>'+('This article explains the phrase verify you are human and how geetest or Cloudflare challenges work. '.repeat(20))+'<pre>&lt;form action="/captcha/check"&gt;&lt;/form&gt;</pre></article>';
 assert.equal(classifyPage({html}).state,'readable');assert.equal(classifyPage({html:'<main>这是一篇介绍验证码、人机验证和登录流程的正常技术说明，其中提供开发步骤和示例，拥有足够的正文可供阅读。</main>'}).state,'readable');
});

test('login and JavaScript-only shells have explicit restricted reasons while normal no-script notices do not block articles',()=>{
 assert.equal(classifyPage({html:'<title>登录 - 平台</title><form><input type="password">请先登录后查看收藏</form>'+('nav '.repeat(200))}).reason,'login_required');
 assert.equal(classifyPage({html:'<title>商户详情</title><noscript>Please enable JavaScript</noscript><div id="app"></div><script src="/app.js"></script>'}).reason,'javascript_required');
 assert.equal(classifyPage({html:'<title>Detailed guide</title><noscript>Please enable JavaScript for analytics.</noscript><article>'+('Useful public guide content. '.repeat(60))+'</article>'}).state,'readable');
 assert.equal(classifyPage({html:'<title>Empty</title>'}).state,'empty');
});
