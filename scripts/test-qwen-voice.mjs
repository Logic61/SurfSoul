import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {synthesizeToFile} from '../src/voice-tts.js';
import {QWEN_VOICE_ENDPOINT, QWEN_VOICE_LANGUAGES, qwenVoiceForLanguage} from '../src/qwen-voice.js';

test('Language picks the cloud model and voice, with isolated credentials and cached valid WAV', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'surfcore-qwen-voice-'));
  const previous = process.env.QWEN_API_KEY;
  process.env.QWEN_API_KEY = 'fixture-only';
  const wav = Buffer.alloc(524);
  wav.write('RIFF',0);
  wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16);
  wav.writeUInt32LE(48000,28);
  wav.write('data',36);
  wav.writeUInt32LE(0xffffffff,40);
  const inputs = [];
  const fetchImpl = async (url, options) => {
    if (url === QWEN_VOICE_ENDPOINT) {
      assert.equal(options.headers.authorization,'Bearer fixture-only');
      assert.equal(options.redirect,'error');
      const {model, input} = JSON.parse(options.body);
      assert.equal(input.text,'喂，等阵。');
      assert.equal(input.format,'wav');
      assert.equal(input.sample_rate,24000);
      inputs.push([model,input.voice,input.language_hints]);
      return Response.json({output:{audio:{url:'http://fixture.oss-cn-beijing.aliyuncs.com/audio.wav'}}});
    }
    assert.equal(url,'https://fixture.oss-cn-beijing.aliyuncs.com/audio.wav');
    assert.equal(options.headers,undefined);
    return new Response(wav);
  };
  const make = language => synthesizeToFile({text:'喂，等阵。',language,fetchImpl,outDir:dir});
  try {
    const first = await make('zh-yue');
    assert.equal(first.durationMs,10);
    assert.equal((await make('zh-yue')).cached,true);
    const mandarin = await make('zh');
    const minnan = await make('nan');
    assert.equal(new Set([first.path,mandarin.path,minnan.path]).size,3);
    assert.equal(minnan.durationMs,10);
    assert.equal((await make('nan')).cached,true);
    const spanish = await make('es');
    const mexican = await make('es-mx');
    assert.notEqual(spanish.path,mexican.path);
    assert.equal((await make('es-mx')).cached,true);
    await make('ja');
    await make('tl');
    assert.deepEqual(inputs,[
      ['qwen-audio-3.1-tts-flash','longanhuan_v3.1',['zh-yue']],
      ['qwen-audio-3.1-tts-flash','longanhuan_v3.1',undefined],
      ['cosyvoice-v3-flash','longanmin_v3',undefined],
      ['qwen-audio-3.1-tts-flash','qwen-audio-3.1-tts-flash-albor_es',undefined],
      ['qwen-audio-3.1-tts-flash','qwen-audio-3.1-tts-flash-brisa_es_mx',undefined],
      ['qwen-audio-3.1-tts-flash','longanhuan_v3.1',['ja']],
      ['qwen-audio-3.1-tts-flash','qwen-audio-3.1-tts-flash-hiraya_tl',undefined],
    ]);
    await assert.rejects(make('made-up'),{statusCode:400});
  } finally {
    if (previous === undefined) delete process.env.QWEN_API_KEY;
    else process.env.QWEN_API_KEY = previous;
    for (const name of await fs.readdir(dir)) await fs.unlink(path.join(dir,name));
    await fs.rmdir(dir);
  }
});

test('The QQ language choices expose unique routes for the supported voice catalogue', () => {
  assert.equal(new Set(QWEN_VOICE_LANGUAGES).size,QWEN_VOICE_LANGUAGES.length);
  assert.equal(QWEN_VOICE_LANGUAGES.length,76);
  assert.deepEqual(qwenVoiceForLanguage('pt-br'),{
    model:'qwen-audio-3.1-tts-flash',
    voice:'qwen-audio-3.1-tts-flash-aurora_pt_br',
  });
  assert.deepEqual(qwenVoiceForLanguage('crs'),{
    model:'qwen-audio-3.1-tts-flash',
    voice:'qwen-audio-3.1-tts-flash-zetwal_crs',
  });
});
