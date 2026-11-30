import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createQqRvc, RVC_IDLE_MS } from '../src/qq-rvc.js';
import { listRvcVoices, rvcPreviewFile } from '../plugins/surfcore/lib/voice-catalog.js';

const fakeWorker = `
  const fs = require('node:fs');
  const readline = require('node:readline');
  const cp = require('node:child_process');
  const index = cp.spawn(process.execPath,['-e','process.stdin.resume();'],{stdio:['pipe','ignore','ignore'],windowsHide:true});
  console.log(JSON.stringify({ready:true,device:'fixture:'+index.pid}));
  const rl=readline.createInterface({input:process.stdin});
  rl.on('close',()=>index.stdin.end());
  rl.on('line', line => {
    const job = JSON.parse(line);
    const run=()=>{
      if (job.source.endsWith('broken.wav')) process.exit(7);
      fs.copyFileSync(job.source, job.output);
      console.log(JSON.stringify({id:job.id,ok:true}));
    };
    if(job.source.endsWith('slow.wav'))setTimeout(run,450);
    else run();
  });
`;

test('resident voice shares one process, reuses cached conversion, and falls back after a worker exit', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-rvc-test-'));
  const wav = Buffer.alloc(46);
  wav.write('RIFF',0);
  wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);
  wav.writeUInt32LE(2000,28);
  wav.write('data',36);
  wav.writeUInt32LE(2,40);
  const source = name => ({path:path.join(dir,name+'.wav'),durationMs:1,cached:false});
  for (const name of ['a','b','broken']) await fs.writeFile(source(name).path,wav);
  const models = [];
  const profiles = [];
  const options = {enabled:true,python:'fake',runtimeDir:dir,cacheDir:dir,
    spawnWorker:(_cmd,args,spawnOptions)=>{
      assert.equal(spawnOptions.env.PYTHONIOENCODING, 'utf-8');
      models.push(args.at(-1));
      profiles.push([
        spawnOptions.env.SURFCORE_RVC_PITCH, spawnOptions.env.SURFCORE_RVC_INDEX_RATE,
      ]);
      return spawn(process.execPath,['-e',fakeWorker],spawnOptions);
    }};
  const worker = createQqRvc(options);
  const furina = createQqRvc({...options,model:'furina'});
  const tuned = createQqRvc({...options,model:'furina',pitch:-1,indexRate:0.5});
  try {
    assert.deepEqual(models,[]);
    assert.equal(worker.status().phase,'idle');
    const results = await Promise.all([worker.convert(source('a')),worker.convert(source('a')),worker.convert(source('b'))]);
    assert.equal(worker.status().phase,'ready');
    assert.equal(worker.status().model,'woyanisha08');
    for (const result of results) assert.equal(result.rvcApplied,true);
    assert.equal(worker.status().completed,2);
    assert.equal((await worker.convert(source('a'))).cached,true);
    const switched = await furina.convert(source('a'));
    assert.deepEqual(models,['woyanisha08','furina']);
    assert.equal(furina.status().model,'furina');
    assert.equal(switched.rvcApplied,true);
    assert.equal(switched.cached,false);
    assert.notEqual(switched.path,results[0].path);
    assert.equal((await furina.convert(source('a'))).cached,true);
    const adjusted = await tuned.convert(source('a'));
    assert.equal(adjusted.rvcApplied,true);
    assert.equal(tuned.status().pitch,-1);
    assert.equal(tuned.status().indexRate,0.5);
    assert.equal(adjusted.cached,false);
    assert.notEqual(adjusted.path,switched.path);
    assert.deepEqual(profiles,[['0','0.45'],['0','0.45'],['-1','0.5']]);
    const broken = source('broken');
    assert.equal(await worker.convert(broken),broken);
    assert.equal(worker.status().phase,'idle');
  } finally {
    await Promise.all([worker.stop(), furina.stop(), tuned.stop()]);
    for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir,name));
    await fs.rmdir(dir);
  }
});

test('the settings catalog requires both local model files and confines audio previews', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-rvc-catalog-'));
  const voice = path.join(dir, 'voice');
  const qq = { socialV2: { voice: { tts: { rvc: { runtimeDir: dir } } } } };
  try {
    await fs.mkdir(voice);
    for (const file of ['yuri-normal.pth', 'yuri-normal.index', 'yuri-normal.wav', 'partial.pth', 'partial.wav']) {
      await fs.writeFile(path.join(voice, file), 'fixture');
    }
    assert.deepEqual(listRvcVoices(qq), [
      { id:'yuri-normal', label:'Yuri · 内录版', pitch:-1, indexRate:0.5, preview:true },
    ]);
    assert.equal(rvcPreviewFile(qq, 'yuri-normal'), path.join(voice, 'yuri-normal.wav'));
    assert.equal(rvcPreviewFile(qq, 'partial'), null);
    assert.equal(rvcPreviewFile(qq, '../yuri-normal'), null);
    assert.deepEqual(listRvcVoices({}), []);
  } finally {
    for (const name of await fs.readdir(voice)) await fs.unlink(path.join(voice, name));
    await fs.rmdir(voice);
    await fs.rmdir(dir);
  }
});

test('idle waits for the last conversion, shuts down converter + index, and only restarts on a new cache miss', async () => {
  assert.equal(RVC_IDLE_MS, 5 * 60_000);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-rvc-lazy-'));
  let launches = 0;
  const worker = createQqRvc({enabled:true, python:'fake', runtimeDir:dir, cacheDir:dir,
    idleMs:100, startupMs:4000, spawnWorker:(_cmd,args,opts)=>{
      launches++;
      return spawn(process.execPath,['-e',fakeWorker],opts);
    }});
  const source = name => ({path:path.join(dir,name+'.wav'),durationMs:1,cached:false});
  const up = pid => { try { process.kill(pid,0); return true; } catch (e) { if(e.code !== 'ESRCH') throw e; return false; } };
  try {
    const wav=Buffer.alloc(46);
    wav.write('RIFF',0); wav.write('WAVEfmt ',8);
    wav.writeUInt32LE(16,16); wav.writeUInt32LE(2000,28); wav.write('data',36); wav.writeUInt32LE(2,40);
    for (const name of ['slow','next']) await fs.writeFile(source(name).path,wav);
    assert.equal(worker.status().phase,'idle');
    assert.equal(launches,0);
    const item = worker.convert(source('slow'));
    const readyBy=Date.now()+3000;
    while (worker.status().phase !== 'ready' && Date.now()<readyBy) await delay(10);
    assert.equal(worker.status().phase,'ready');
    const pid = worker.status().pid;
    const indexPid = Number(worker.status().device.split(':')[1]);
    assert.ok(indexPid > 0 && up(indexPid));
    await delay(140);
    assert.equal(worker.status().pid,pid,'long active conversion must not be stopped');
    assert.equal((await item).rvcApplied,true);
    assert.equal(worker.status().pid,pid);
    const stopBy=Date.now()+3500;
    while ((up(pid)||up(indexPid)) && Date.now()<stopBy) await delay(15);
    assert.equal(up(pid),false);
    assert.equal(up(indexPid),false);
    await delay(120);
    assert.equal(launches,1,'no idle or failure respawn timer');
    assert.equal((await worker.convert(source('slow'))).cached,true);
    assert.equal(launches,1);
    assert.equal((await worker.convert(source('next'))).rvcApplied,true);
    assert.equal(launches,2);
  } finally {
    await worker.stop();
    for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir,name));
    await fs.rmdir(dir);
  }
});

test('cold startup timeout returns original speech and leaves RVC idle', async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'qq-rvc-cold-timeout-'));
  const file={path:path.join(dir,'test.wav')};
  let count=0;
  const worker=createQqRvc({enabled:true, python:'fake', runtimeDir:dir, cacheDir:dir, startupMs:150,
    spawnWorker:(_cmd,args,opts)=>{count++;return spawn(process.execPath,['-e',"process.stdin.resume();"],opts);}});
  try {
    const results=await Promise.all([worker.convert(file),worker.convert(file)]);
    assert.deepEqual(results,[file,file]);
    assert.equal(worker.status().phase,'idle');
    await delay(180);
    assert.equal(count,1);
  } finally { await worker.stop(); await fs.rmdir(dir); }
});
