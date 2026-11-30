import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createInteractionOutcome } from '../src/interaction-outcome.js';

const plugin = process.env.SURFCORE_WHALE_INTERACTION_FIXTURE;
const realSharedApi = new URL('../plugins/surfcore/lib/whale-memory.js', import.meta.url).href;
const pages = { text:'721203899129659408', image:'716752002311258165', late:'721203899129659409' };
const imageOid = '209488757', rpid = '9007199254740995';

test('independent Bili publication and inbox use the existing role outcome store', { skip:!plugin }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-shared-receipts-'));
  t.after(() => fs.rmSync(home, { recursive:true, force:true }));
  const dsh = path.join(home,'dsh'), chars = path.join(dsh,'surfcore','characters');
  const account = path.join(home,'.bili-ai');
  const shared = path.join(dsh,'plugins','surfcore','lib');
  const qqRoot = path.join(home,'qq-settings-fixture');
  const unified = path.join(dsh,'surfcore','config.json');
  const config = path.join(dsh,'bili-whale.config.json');
  const pointer = path.join(chars,'current.json');
  const requests = path.join(home,'requests');
  const preset = path.join(home,'transport.mjs');
  for (const dir of [account,shared,path.join(qqRoot,'src'),path.join(chars,'one'),path.join(chars,'two')]) {
    fs.mkdirSync(dir,{recursive:true});
  }
  const write = (file,value) => fs.writeFileSync(file,JSON.stringify(value));
  write(path.join(qqRoot,'config.json'),{});
  fs.writeFileSync(path.join(qqRoot,'src','bridge.js'),'// project marker for path resolution');
  const setRole = (id,epoch) => {
    write(pointer,{id,epoch});
    write(config,{sharedMemory:{character:id,topics:false},self:{mid:'42'}});
  };
  setRole('one',1);
  write(path.join(shared,'package.json'),{type:'module'});
  fs.writeFileSync(path.join(shared,'whale-memory.js'),`export * from ${JSON.stringify(realSharedApi)};`);
  write(path.join(account,'credentials.json'),{sessdata:'fixture-only',bili_jct:'fixture-only',buvid3:'fixture-only'});
  const image = path.join(home,'image.png'), img = Buffer.alloc(24);
  img.write('\x89PNG',0,'latin1');
  img.writeUInt32BE(1,16);
  img.writeUInt32BE(1,20);
  fs.writeFileSync(image,img);
  fs.writeFileSync(preset,`
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const nav = {mid:42,uname:'fixture',isLogin:true,wbi_img:{
      img_url:'https://example.invalid/7cd084941338484aae1ad9425b84077c.png',
      sub_url:'https://example.invalid/4932caff0ff746eab6f01bf08b70ac45.png',
    }};
    const switchRole = () => fs.writeFileSync(process.env.FIXTURE_ROLE,JSON.stringify({id:'one',epoch:2}));
    globalThis.fetch = async (address,options = {}) => {
      const target = new URL(address);
      assert.equal(target.hostname,'api.bilibili.com');
      fs.appendFileSync(process.env.FIXTURE_REQUESTS,target.pathname+'\\n');
      const mode = process.env.FIXTURE_MODE;
      switch (target.pathname) {
        case '/x/web-interface/nav': return Response.json({code:0,data:nav});
        case '/x/v2/reply':
        case '/x/v2/reply/main':
          return Response.json({code:0,data:{replies:[]}});
        case '/x/v2/reply/add':
          return new Response('{"code":0,"data":{"rpid":${rpid}}}',{headers:{'content-type':'application/json'}});
        case '/x/dynamic/feed/draw/upload_bfs':
          return Response.json({code:0,data:{image_url:'https://example.invalid/image.png',image_width:1,image_height:1,img_size:1}});
        case '/x/dynamic/feed/create/dyn': {
          if (mode==='reject') return Response.json({code:-111});
          if (mode==='missing') return Response.json({code:0});
          if (mode==='http') return Response.json({code:0,data:{dyn_id_str:'${pages.late}'}},{status:500});
          if (mode==='late') switchRole();
          const id = mode==='image' ? '${pages.image}' : mode==='late' ? '${pages.late}' : '${pages.text}';
          return new Response('{"code":0,"data":{"dyn_id":'+id+'}}',{headers:{'content-type':'application/json'}});
        }
        case '/x/msgfeed/reply':
        case '/x/msgfeed/at':
          if (mode==='switch') switchRole();
          return Response.json({code:0,data:{items:JSON.parse(process.env.FIXTURE_NOTICES)}});
        case '/x/polymer/web-dynamic/v1/detail':
          assert.equal(new Headers(options.headers).get('cookie'),null);
          assert.equal(target.searchParams.get('id'),'${pages.image}');
          return Response.json({code:0,data:{item:{id_str:'${pages.image}',basic:{comment_id_str:'${imageOid}',comment_type:11},
            modules:{module_author:{mid:42}}}}});
        default: throw new Error('Unexpected offline endpoint '+target.pathname);
      }
    };
  `);
  const moduleUrl = file => pathToFileURL(path.resolve(plugin,file)).href;
  const run = (entry,args = [],{ mode='', notices=[], status=0 } = {}) => {
    const env = { ...process.env, HOME:home, USERPROFILE:home, DSH_HOME:dsh, DSH_NODE:process.execPath,
      BILI_WHALE_CONFIG:config, BILI_ME_MID:'42', BILI_TRAFFIC_TEST:'1', NODE_TEST_CONTEXT:'child-v8', SURFCORE_ROOT:qqRoot,
      NODE_OPTIONS:`--import=${pathToFileURL(preset).href}`, FIXTURE_ROLE:pointer,
      FIXTURE_REQUESTS:requests, FIXTURE_MODE:mode, FIXTURE_NOTICES:JSON.stringify(notices) };
    delete env.DSH_SESSION_ID;
    delete env.BILI_WHALE_WRITE_SCOPE;
    delete env.SURFCORE_QQBOT_ROOT;
    const call = spawnSync(process.execPath,[...entry,...args],{env,encoding:'utf8',timeout:18000});
    assert.equal(call.error,undefined);
    assert.equal(call.status,status,call.stderr+call.stdout);
    return call.stdout;
  };
  const cli = (name,args,options) => run([fileURLToPath(moduleUrl('tools/commands/'+name+'.mjs'))],args,options);
  const dynamic = (mode,status=0,flag='--go') => cli('dynamic',['post','--text','fake text dynamic',flag],{mode,status});
  const read = (kind,notices,mode) => run(['--input-type=module','--eval',
    `const {pullFeed}=await import(${JSON.stringify(moduleUrl('tools/lib/msgfeed.mjs'))});
    console.log((await pullFeed(${JSON.stringify(kind)},{headers:{cookie:'fixture-only'}})).items.length)`],[],{mode,notices});
  const store = role => createInteractionOutcome({dir:path.join(chars,role,'bili'),channel:'bili'});
  const rows = (kind,scope,role='one') => store(role).events({key:scope}).filter(event => event.kind===kind);
  const notice = (id,type,subject,{ page, parent=0, root=0, uid=43, quote, text='fake audience reply' } = {}) => ({
    id, reply_time:Math.floor(Date.now()/1000)+3, user:{mid:uid},
    item:{ business_id:type, subject_id_str:subject, source_id:id, target_id_str:String(parent), root_id:root,
      uri:page ? `https://www.bilibili.com/opus/${page}#reply${id}` : '', source_content:text, target_reply_content:quote },
  });

  dynamic('',0,'--dry');
  dynamic('reject',1);
  dynamic('http',1);
  dynamic('missing');
  assert.deepEqual(store('one').events(),[]);
  assert.match(dynamic('text'),new RegExp(pages.text));
  cli('dynamic-image',['--image',image,'--text','fake image dynamic','--go'],{mode:'image'});
  cli('comment',['--oid',imageOid,'--referer',`https://www.bilibili.com/opus/${pages.image}`,
    '--type','11','--message','fake comment','--go']);
  assert.equal(rows('sent','dynamic/'+pages.text).length,1);
  assert.equal(rows('sent','dynamic/'+pages.image).length,1);
  assert.equal(rows('sent','11/'+imageOid).length,1);

  const notices = [notice(91,17,pages.text,{page:pages.text}),notice(92,11,imageOid,{page:pages.image}),
    notice(93,11,imageOid,{root:81,parent:rpid,quote:'fake comment',text:'fake comment, we disagree'}),
    notice(94,11,imageOid,{page:pages.image,uid:42})];
  assert.match(read('at',notices),/4/u);
  assert.equal(rows('reaction').length,0);
  assert.match(read('reply',notices),/4/u);
  assert.match(read('reply',notices),/4/u);
  assert.deepEqual(rows('reaction','dynamic/'+pages.text).map(row=>row.basis),['post-comment']);
  assert.deepEqual(rows('reaction','dynamic/'+pages.image).map(row=>row.basis),['post-comment']);
  assert.deepEqual(rows('reaction','11/'+imageOid).map(row=>row.basis),['quote']);
  assert.equal(rows('reaction','11/'+imageOid)[0].verifiedQuoteText,true);
  assert.equal(rows('reaction','11/'+imageOid)[0].echo,true);
  assert.equal(fs.readFileSync(requests,'utf8').split('/x/polymer/web-dynamic/v1/detail').length - 1,1);
  assert.doesNotMatch(JSON.stringify(store('one').events()),/fake audience reply|fake text dynamic|fake comment|we disagree/);

  assert.match(read('reply',[notice(95,17,pages.text,{page:pages.text})],'switch'),/1/u);
  assert.equal(rows('reaction','dynamic/'+pages.text).length,1);
  setRole('one',1);
  dynamic('late');
  assert.equal(rows('sent','dynamic/'+pages.late).length,1,'accepted publication remains with its dispatch role');
  setRole('two',3);
  assert.match(read('reply',notices),/4/u);
  assert.deepEqual(store('two').events(),[]);

  write(unified,{memoryCard:{enabled:false}});
  assert.match(dynamic('text'),new RegExp(pages.text));
  assert.deepEqual(store('two').events(),[]);
  write(unified,{memoryCard:{enabled:true}});
  write(config,{sharedMemory:false,self:{mid:'42'}});
  assert.match(dynamic('text'),new RegExp(pages.text));
  assert.deepEqual(store('two').events(),[]);
  setRole('two',4);
  fs.renameSync(path.join(shared,'whale-memory.js'),path.join(shared,'whale-memory.disabled'));
  assert.match(dynamic('text'),new RegExp(pages.text));
  assert.deepEqual(store('two').events(),[]);
});
