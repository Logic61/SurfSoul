import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { prepareQqVisionImage } from '../src/qq-gif-preview.js';
import { readQqMessageFiles } from '../src/qq-message-files.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const frameSize = 56;
const colours = [[255,0,0],[0,255,0],[0,0,255],[255,220,0]];
const gif = await sharp(Buffer.concat(colours.map(rgb => Buffer.from(Array.from({length:frameSize*frameSize},()=>rgb).flat()))),
  {raw:{width:frameSize,height:frameSize*colours.length,pageHeight:frameSize,channels:3}})
  .gif({delay:[100,100,100,100]}).toBuffer();

test('GIF yields distinct sampled frames in reading order as a single JPEG', async () => {
  const preview = await prepareQqVisionImage({buffer:gif,mimeType:'image/gif'});
  assert.equal(preview.mimeType,'image/jpeg');
  assert.match(preview.text,/0\.00、0\.10、0\.20、0\.30 秒/);
  const {data,info} = await sharp(preview.buffer).raw().toBuffer({resolveWithObject:true});
  const centres = [[28,28],[92,28],[28,92],[92,92]];
  for (const [index,[x,y]] of centres.entries()) {
    const byte = (y*info.width+x)*info.channels;
    assert.ok(colours[index].every((value,channel)=>Math.abs(value-data[byte+channel])<20));
  }
  const plain = {mimeType:'image/jpeg',buffer:preview.buffer};
  assert.equal(await prepareQqVisionImage(plain),plain);
  const broken = await prepareQqVisionImage({buffer:Buffer.from('GIF89a'),mimeType:'image/gif'});
  assert.match(broken.text,/失败/);
  assert.equal(broken.buffer,undefined);
});

test('QQ image tool and inline attachments convert GIF by its bytes even with a jpg message name', async () => {
  const h = await bridgeHarness();
  let server;
  try {
    h.setMode('reserved2');
    h.bot.getImage = async () => ({base64:gif.toString('base64')});
    const media = [{kind:'image',file:'fixture.jpg'}];
    h.appendSocialV2Message('group:456','群友','[图片]','[图片]',false,false,789,media);
    server = h.startConsoleServer();
    if (!server.listening) await new Promise(resolve=>server.once('listening',resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/images/message?key=group%3A456&messageId=789`,
      {headers:{'x-console-token':'fixture-console-token','x-agent-token':h.getSocialV2State('group:456').agentToken}});
    const result = await response.json();
    assert.equal(response.status,200,result.error);
    assert.equal(result.images[0].mimeType,'image/jpeg');
    assert.match(result.images[0].text,/GIF 动图/);
    assert.deepEqual(Array.from(await h.resolveMediaList(media),part=>part.mediaType ?? part.type),['text','image/jpeg']);

    h.bot.getMessage = async () => ({group_id:456,message_id:789,message:[{type:'file',data:{name:'fixture.gif',file_id:'fixture'}}]});
    h.bot.getGroupFileUrl = async () => ({url:'https://example.invalid/file'});
    const files = await readQqMessageFiles({bot:h.bot,kind:'group',peer:456,messageId:789,
      maxCount:2,maxBytes:1024*1024,imagesEnabled:true,acceptImage:buffer=>({buffer,mimeType:'image/gif'}),
      download:async()=>({buffer:gif})});
    assert.equal(files[0].mimeType,'image/jpeg');
    assert.match(files[0].note,/GIF 动图/);
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await h.close();
  }
});
