import assert from 'node:assert/strict';
import { studyReply, cloudSpeech } from '../lib/study-model.js';
import { createStudyAudio } from '../lib/study-audio.js';
import { studyGrowthRefs } from '../lib/study-growth.js';
const body = { provider: 'local', frame: '/9j/2Q==', model: 'qwen3.5:latest' };
const role = { name: '甘棠' };
let requests = [];
async function infer(privacy, ollama) {
  requests = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/version')) return Response.json(ollama ? { version: '0.40' } : {});
    const payload = JSON.parse(init.body);
    requests.push(payload);
    const message = { content: JSON.stringify({ privacy, reply: '五' }) };
    return Response.json(ollama ? { message, eval_count: 14 } : { choices: [{ message }] });
  };
  return studyReply(body, { role, fetchImpl, signal: AbortSignal.timeout(1000) });
}
assert.equal((await infer('none', true)).text, '五');
assert.equal(requests[0].think, false);
assert.ok(requests[0].format.required.includes('privacy'));
assert.equal(requests[0].messages[0].images[0], body.frame);
assert.equal((await infer('sensitive', true)).text, '');
assert.equal((await infer('none', false)).text, '五');
assert.equal(requests[0].response_format.type, 'json_object');

{
  const probes = [];
  let fail = false;
  const fetchImpl = async url => {
    if (String(url).endsWith('/api/version')) { probes.push(new URL(url).port); return Response.json({version:'fixture'}); }
    if (fail) return new Response('', {status:503});
    return Response.json({message:{content:'{"privacy":"none","reply":"好"}'}});
  };
  const ask = port => studyReply({...body, port}, {role, fetchImpl});
  await ask(18001); await ask(18001); await ask(18002);
  fail = true;
  await assert.rejects(ask(18002), /503/);
  fail = false;
  await ask(18002);
  assert.deepEqual(probes, ['18001','18002','18002']);
}
{
  const prompts = [];
  let current = { ...role, growth:'· 旧习惯' };
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/version')) {
      current = { ...role, growth:'· 第一版批准习惯' };
      return new Response('', { status:404 });
    }
    const payload = JSON.parse(init.body);
    prompts.push(payload.messages[0].content[0].text);
    if (payload.response_format) {
      current = { ...role, growth:'· 第二版批准习惯' };
      return new Response('unsupported response_format', { status:422 });
    }
    return Response.json({choices:[{message:{content:'{"privacy":"none","reply":"好"}'}}]});
  };
  const retried = await studyReply({ ...body, recent:'任意客户端文本' }, { role, readRoleForSubmit:() => current,
    readRecentForSubmit: () => '按角色保存的伴学回答', fetchImpl });
  assert.match(prompts[0], /第一版批准习惯/u);
  assert.match(prompts[1], /第二版批准习惯/u);
  assert.doesNotMatch(prompts[0]+prompts[1], /旧习惯/u);
  assert.ok(prompts.every((prompt) => prompt.includes('按角色保存的伴学回答')));
  assert.doesNotMatch(prompts.join('\n'), /任意客户端文本/u);
  assert.doesNotMatch(prompts[1], /第一版批准习惯/u);
  assert.deepEqual(retried.growthRefs, [...studyGrowthRefs('· 第二版批准习惯')], '备用协议只为真正生成结果的提交存成长依据');
  const codex = async ({ promptForSubmit }) => {
    await Promise.resolve();
    current = { ...role, growth:'· Codex 准备后审批' };
    assert.match(promptForSubmit(), /Codex 准备后审批/u);
    return '{"privacy":"none","reply":"好"}';
  };
  const cli = await studyReply({ ...body, provider:'codex' }, { role, readRoleForSubmit:() => current, codex });
  assert.equal(cli.text, '好');
  assert.deepEqual(cli.growthRefs, [...studyGrowthRefs('· Codex 准备后审批')]);
}
let syntheses = 0;
const audio = createStudyAudio({ chat: { synthesize: async () => { syntheses++; return {ok:true,key:'42'}; } },
  audioUrlFor:key=>'/fixture/'+key, prefix:'/study/audio/', token:()=> 'test' });
const ticket = audio.issue('五', 'pet');
assert.equal(syntheses, 0);
const id = ticket.url.split('/').pop().split('?')[0];
function response() { return { writeHead(code, headers) {this.code=code;this.headers=headers;},end() {this.writableEnded=true;} }; }
const first = response(), second = response();
await Promise.all([audio.serve(id,first),audio.serve(id,second)]);
assert.equal(syntheses,1);
assert.equal(first.code,302);
assert.equal(second.headers.Location,'/fixture/42');

{
  let epoch = 1;
  const synthesizing = Promise.withResolvers();
  const start = Promise.withResolvers();
  const scoped = createStudyAudio({ chat:{
    isRoleCurrent: role => role.epoch === epoch,
    async synthesize() { start.resolve(); return synthesizing.promise; },
  }, audioUrlFor: key => '/fixture/'+key, prefix:'/study/audio/', token:() => 'test' });
  const keyOf = ticket => ticket.url.split('/').pop().split('?')[0];
  const original = { id:'same-character', epoch };
  const pending = scoped.issue('正在合成', 'pet', undefined, original);
  const notOpened = scoped.issue('尚未打开', 'pet', undefined, original);
  const inFlight = response();
  const waiting = scoped.serve(keyOf(pending), inFlight);
  await start.promise;
  assert.equal(scoped.isBusy(), true);
  epoch += 2;
  synthesizing.resolve({ ok:true, key:'42' });
  await waiting;
  assert.equal(scoped.isBusy(), false);
  assert.equal(inFlight.code, 409);
  const later = response();
  await scoped.serve(keyOf(notOpened), later);
  assert.equal(later.code,409);
  const fresh = response();
  await scoped.serve(keyOf(scoped.issue('当前角色', 'pet', undefined, { ...original, epoch })), fresh);
  assert.equal(fresh.headers.Location, '/fixture/42');
}

const upstreamVoices = [];
const previousFetch = globalThis.fetch;
const previousQwenKey = process.env.QWEN_API_KEY;
try {
  process.env.QWEN_API_KEY = 'fixture';
  globalThis.fetch = async (_url, request) => {
    if (request.method === 'POST') {
      const body = JSON.parse(request.body);
      assert.equal(body.model, 'qwen-audio-3.1-tts-flash');
      upstreamVoices.push(body.input.voice);
      return Response.json({output:{audio:{url:'https://fixture.aliyuncs.com/audio.wav'}}});
    }
    const wav = Buffer.alloc(96);
    wav.write('RIFF', 0);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(48000, 28);
    wav.write('data', 36);
    wav.writeUInt32LE(0xffffffff, 40);
    return new Response(wav);
  };
  const stream = createStudyAudio({ chat:{}, prefix:'/study/audio/', token:()=>'fixture' });
  const output = () => ({ ...response(), write() { return true; } });
  const spoken = stream.issue('同一句', 'deepseek', 'tide');
  const key = spoken.url.slice('/study/audio/'.length).split('?')[0];
  await stream.serve(key, output());
  await stream.serveChat('old', {text:'同一句'}, output());
  await stream.serveChat('new', {text:'同一句',voiceId:'tide'}, output());
  await stream.serveChat('new', {text:'同一句',voiceId:'tide'}, output());
  await cloudSpeech('同一句', undefined, 'tide');
  assert.deepEqual(upstreamVoices, ['xunanchuan_v3.1','longanhuan_v3.1','xunanchuan_v3.1','xunanchuan_v3.1']);

  {
    const fetchSpeech = globalThis.fetch;
    const scope = {id:'fixture-sources',epoch:1};
    const cloud = createStudyAudio({chat:{isRoleCurrent: () => true}, prefix:'/study/audio/', token:()=>'fixture'});
    let allowed = true;
    const message = {text:'带来源的普通复述',voiceId:'tide',canSynthesize:() => allowed};
    const beforeSubmit = output();
    const outside = upstreamVoices.length;
    const pendingSubmit = cloud.serveChat('before-qwen-post',message,beforeSubmit,scope);
    // Qwen has begun preparing the key, but its fetch has not received text.
    allowed = false;
    await pendingSubmit;
    assert.equal(upstreamVoices.length,outside,'等待凭据时撤回，不能向 Qwen 提交复述');
    assert.equal(beforeSubmit.code,409);

    const postStarted = Promise.withResolvers();
    const postRelease = Promise.withResolvers();
    let downloads = 0;
    globalThis.fetch = async (url,init) => {
      if (init.method === 'POST') {
        assert.equal(JSON.parse(init.body).input.text,message.text);
        postStarted.resolve();
        await postRelease.promise;
      } else downloads++;
      return fetchSpeech(url,init);
    };
    try {
      allowed = true;
      const afterSubmit = {...response(), serviceError:null, write() { this.serviceError = '旧语音回包'; return true; }};
      const stillWaiting = cloud.serveChat('after-qwen-post',message,afterSubmit,scope);
      await Promise.race([postStarted.promise,stillWaiting.then(()=>assert.fail('应先到达隔离 Qwen 提交'))]);
      allowed = false;
      postRelease.resolve();
      await stillWaiting;
      assert.equal(afterSubmit.code,409);
      assert.equal(afterSubmit.serviceError,null);
      assert.equal(downloads,0,'已撤回的语音回包无需下载');
      assert.equal(cloud.isBusy(),false);

      allowed = true;
      const restored = output();
      await cloud.serveChat('after-qwen-post',message,restored,scope);
      assert.equal(restored.code,200,'同一来源恢复后允许点播');
      assert.equal(downloads,1);
    } finally {
      postRelease.resolve();
      globalThis.fetch = fetchSpeech;
    }
  }

  let epoch = 1;
  const download = Promise.withResolvers();
  const resumeDownload = Promise.withResolvers();
  const responseForSpeech = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    const value = await responseForSpeech(url, request);
    if (request.method !== 'POST') {
      download.resolve();
      await resumeDownload.promise;
    }
    return value;
  };
  const scoped = createStudyAudio({ chat:{isRoleCurrent: role => role.epoch === epoch}, prefix:'/study/audio/', token:()=>'fixture' });
  const audio = scoped.issue('即将播报', 'deepseek', 'tide', {id:'fixture',epoch});
  const obsolete = { ...response(), write() { assert.fail('old role audio reached the response'); } };
  const result = scoped.serve(audio.url.slice('/study/audio/'.length).split('?')[0], obsolete);
  await download.promise;
  assert.equal(scoped.isBusy(), true);
  epoch += 1;
  resumeDownload.resolve();
  await result;
  assert.equal(obsolete.code, 409);
  assert.equal(scoped.isBusy(), false);
} finally {
  globalThis.fetch = previousFetch;
  if (previousQwenKey === undefined) delete process.env.QWEN_API_KEY;
  else process.env.QWEN_API_KEY = previousQwenKey;
}
console.log('PASS local structured vision, private frames, compatible endpoint, deferred and deduplicated audio.');
