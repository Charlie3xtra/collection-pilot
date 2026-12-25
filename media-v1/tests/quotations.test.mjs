import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {quoteOptions} from '../quotations.mjs';

test('literal options preserve every original character and deterministic IDs',()=>{
 const text='開源項目與使用說明。\r\n保留繁體、簡體、標點與真正的換行。\n  不改寫原文。';
 assert.deepEqual(quoteOptions(text),[{id:'q_'+createHash('sha256').update(text).digest('hex').slice(0,16),text}]);assert.deepEqual(quoteOptions(text),quoteOptions(text));assert.deepEqual(quoteOptions(' \n\t'),[]);
});

test('comment wrappers do not change quote IDs or the original comment excerpts',()=>{
 const text='店主回复：入口在北门。\n地址请以店铺页面为准。';
 for(const prefix of ['公开评论（作者回复，不能视为独立核实）：\n','公开评论（普通用户线索，不能视为独立核实）：\n','公开评论线索（普通用户说法，不能视为独立核实）：\n'])assert.deepEqual(quoteOptions(prefix+text),quoteOptions(text));
});

test('long options are bounded literal windows covering the query-context head',()=>{
 const text=Array.from({length:140},(_,i)=>'段'+i+'：'+String(i).padStart(3,'0')+'甲'.repeat(145)+'。\n').join('');
 const options=quoteOptions(text);assert.ok(options.length<=20);assert.ok(options.every(o=>/^q_[a-f0-9]{16}$/.test(o.id)));assert.equal(new Set(options.map(o=>o.id)).size,options.length);assert.deepEqual(options,quoteOptions(text));
 const spans=options.map(o=>{const start=text.indexOf(o.text);assert.ok(start>=0);assert.ok(o.text.length<=250);return [start,start+o.text.length];});
 for(let character=2450;character<2700;character++)assert.ok(spans.some(([start,end])=>start<=character&&end>character),'query hit and nearby context must have a literal option');
});

test('unbroken astral text is never split inside a Unicode code point',()=>{
 for(const option of quoteOptions('😀'.repeat(500))){const first=option.text.charCodeAt(0),last=option.text.charCodeAt(option.text.length-1);assert.ok(first<0xDC00||first>0xDFFF);assert.ok(last<0xD800||last>0xDBFF);assert.ok(('😀'.repeat(500)).includes(option.text));}
});

test('content hash IDs change with actual text and repeated literal chunks are deduplicated',()=>{
 assert.notEqual(quoteOptions('同一段实际原文。')[0].id,quoteOptions('同一段实际原文，发生变化。')[0].id);
 const repeated=quoteOptions('甲'.repeat(5000));assert.equal(new Set(repeated.map(option=>option.id)).size,repeated.length);assert.equal(repeated.length,1);
});
