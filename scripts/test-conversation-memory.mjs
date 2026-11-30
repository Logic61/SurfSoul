import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { createConversationMemory } from '../src/conversation-memory.js';
import { createEpisodeRecall } from '../src/episode-recall.js';
import { resolveMemoryCardPaths } from '../src/memory-card.js';

test('真实唤醒构造：改口、历史、群友玩笑、待续和关闭',async()=>{
 const h=await bridgeHarness({config:{ownerQQ:7},files:{'dsh/surfcore/style-notes.md':'- 2026-10-29 叫他「羽」或者「主人」，不要叫「管理员」。'}});
 try{
  let seq=0;
  function say(key,text,id,owner){
   h.appendSocialV2Message(key,'测试',text,text,false,owner,String(++seq),[],String(id),[]);
   return h.buildWakePromptV2(key,'question');
  }
  assert.match(say('private:7','你好呀',7,true),/当前称呼：羽或主人/);
  say('private:7','以后叫我小羽',7,true);
  assert.match(say('private:7','今后就喊我阿棠吧',7,true),/当前称呼：阿棠/);
  assert.doesNotMatch(say('group:8','以后叫我小王',9,false),/当前称呼：/);
  const history=say('private:7','以前让你怎么叫我来着？',7,true);
  assert.match(history,/当前称呼：阿棠/);assert.match(history,/以后叫我小羽.*QQ 消息 2/);assert.match(history,/早期语感笔记/);
  assert.match(say('private:7','以后回复简短一点',7,true),/当前表达偏好：回复简短一点/);
  assert.match(say('private:7','回头再聊电影的结尾',7,true),/本会话明确留待续聊：.*电影的结尾/);
  assert.doesNotMatch(say('group:8','你好',9,false),/本会话明确留待续聊/);
  assert.doesNotMatch(say('private:7','这个话题聊完了',7,true),/本会话明确留待续聊/);
  const memoryDir=path.join(h.temp,'dsh','surfcore','memory');
  fs.writeFileSync(resolveMemoryCardPaths(memoryDir).json,JSON.stringify({records:[],meta:{
   restrictedSourceRefs:['qq:private:7:3',`qq:private:7:${seq}`],
  }}));
  assert.doesNotMatch(say('private:7','我们继续?',7,true),/当前称呼：|本会话明确留待续聊：|叫他「羽」/u);
 }finally{await h.close();}
});

test('重启及旧消息重投不回滚称呼，问句不作为新约定',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'prefs-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const add=(store,id,text)=>store.observe('private:7',{messageId:id,userId:'7',isOwner:true,time:1},7,text);
 const one=createConversationMemory(dir); add(one,'1','以后叫我小林');add(one,'2','以后叫我阿羽');
 const two=createConversationMemory(dir);add(two,'1','以后叫我小林');add(two,'3','以后叫我小林？');
 assert.equal(two.view('private:7',7).address,'阿羽');
});

test('新措辞通过来源找回不同日期的相处经历',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relation-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const paths=resolveMemoryCardPaths(dir);
 const records=['散场后多坐一会儿','散场后留下聊片尾'].map((text,i)=>({id:'r'+i,text,conversationKey:'private:7'}));
 fs.writeFileSync(paths.json,JSON.stringify({records}));
 fs.writeFileSync(paths.narrative,JSON.stringify({episodes:records.map((r,i)=>({id:'e'+i,title:'看电影',text:'那天我们又一起待了一阵。',date:'2026-10-0'+(i+1),covers:[r.id]}))}));
 const recall=createEpisodeRecall(paths);
 assert.match(recall('private:7','咱俩散场后一般干嘛'),/相处线索.*依据：e[01]、e[01]/);
 assert.equal(recall('group:8','咱俩散场后一般干嘛'),'');
});

test('同一活动改口覆盖旧约定，其他活动延续自己的范围',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scope-pref-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const mem=createConversationMemory(dir);
 const add=(id,text)=>mem.observe('private:7',{messageId:id,userId:'7',isOwner:true,time:1},7,text);
 add('one','我喜欢你看完电影主动找我聊观后感');
 add('two','我不再喜欢你看完电影主动找我聊观后感');
 assert.match(mem.view('private:7',7,'看电影').lines.join('\n'),/不再喜欢/);
 assert.doesNotMatch(mem.view('private:7',7,'看电影').lines.join('\n'),/我喜欢你/);
 assert.equal(mem.view('private:7',7,'聊答辩').lines.length,0);
});

test('隐藏较新的会话约定不使旧状态生效，其他允许的资料继续可用',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scoped-prefs-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const paths=resolveMemoryCardPaths(dir);
 fs.writeFileSync(path.join(dir,'qq-group-notes.json'),JSON.stringify({'group:8':{
  members:{'9':{names:['旧人工称呼']},'10':{names:['另一位成员']}},
  terms:[{term:'开车',meaning:'发出组队邀请'}],
 }}));
 const mem=createConversationMemory(dir);
 const now=Date.now();
 const add=(key,id,userId,text)=>mem.observe(key,{messageId:id,userId,isOwner:userId==='7',time:now},7,text);
 add('private:7','1','7','以后叫我小林');
 add('private:7','2','7','今后称呼我阿羽');
 add('private:7','3','7','回头再聊电影的结尾');
 add('private:7','4','7','这个话题聊完了');
 add('private:7','5','7','以后回复简短一点');
 add('group:8','1','9','以后叫我蓝羽');
 add('group:8','2','9','以后叫我灰羽');
 add('group:9','2','9','以后叫我白羽');
 const legacy='- 早期 叫他「旧名」或者「主人」';
 assert.equal(mem.view('private:7',7).address,'阿羽');
 assert.deepEqual(mem.member('group:8','9').names,['灰羽']);
 const write=(refs)=>fs.writeFileSync(paths.json,JSON.stringify({records:[],meta:{restrictedSourceRefs:refs}}));
 write(['qq:private:7:2','qq:private:7:4','qq:group:8:2']);
 const view=mem.view('private:7',7,'以前怎么叫我？',[legacy,'一条无关笔记']);
 assert.equal(view.address,'');
 assert.deepEqual(view.notes,['一条无关笔记']);
 assert.match(view.lines.join('\n'),/主人原话.*以后叫我小林/u);
 assert.match(view.lines.join('\n'),/当前表达偏好：回复简短一点/u);
 assert.doesNotMatch(view.lines.join('\n'),/当前称呼|阿羽|待续|早期语感笔记/u);
 assert.deepEqual(view.evidence.map(row=>row.id),['5']);
 assert.equal(mem.member('group:8','9'),undefined);
 assert.deepEqual(mem.member('group:8','10').names,['另一位成员']);
 assert.deepEqual(mem.member('group:9','9').names,['白羽']);
 assert.deepEqual(mem.groupTerms('group:8','开车'),[{term:'开车',meaning:'发出组队邀请'}]);
 fs.writeFileSync(paths.json,'{');
 assert.equal(mem.view('private:7',7,'',[legacy]).lines.length,0);
 assert.equal(mem.member('group:8','9'),undefined);
 write([]);
 assert.equal(mem.view('private:7',7).address,'阿羽');
 assert.deepEqual(mem.member('group:8','9').names,['灰羽']);
 add('group:9','3','9','回头再聊普通笔记');
 assert.match(mem.view('group:9',7).lines.join('\n'),/普通笔记/u);
 add('group:9','4','9','回头再聊仅本地的交换笔记');
 const privateTopic=mem.view('group:9',7);
 assert.deepEqual(privateTopic.lines,[]);
 assert.deepEqual(privateTopic.evidence,[]);
});
