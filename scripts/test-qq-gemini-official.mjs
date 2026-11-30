import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createGeminiFirstTurn, GEMINI_OFFICIAL_PROVIDER} from '../plugins/surfcore/lib/qq-gemini-official.js';
import {modelsNexusTurn} from '../plugins/surfcore/lib/qq-modelsnexus.js';
import {createModelsNexusAdapter} from '../plugins/surfcore/lib/qq-codex-provider.js';

const selected = 'gemini-4-carbon';
const first = 'gemini-4-hydrogen';
const second = 'gemini-3.8-flash';
const schema = {type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['end','qq_read']},
  arguments:{type:'string'},text:{type:'string'}},required:['action','arguments','text']};
const output = {action:'end',arguments:'{}',text:'ok'};
const request = {model:selected,system:'trusted',input:[{type:'text',text:'user'}],schema};
const catalog = ids => Response.json({models:ids.map(id=>({name:'models/'+id,
  supportedGenerationMethods:['generateContent'],inputTokenLimit:1_048_576}))});
const generate = (text=JSON.stringify(output)) => Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'private thought',thought:true},{text}]}}],
  usageMetadata:{promptTokenCount:55,cachedContentTokenCount:20,candidatesTokenCount:9,thoughtsTokenCount:7}});
const quota = () => Response.json({error:{details:[{'@type':'type.googleapis.com/google.rpc.RetryInfo',retryDelay:'125s'}]}},{status:429});

test('only officially free models are tried, a limited model cools down and the selected free model gets first priority',async()=>{
  let now=1;
  let listed=0;
  const tried=[];
  const turn=createGeminiFirstTurn({clock:()=>now,readKey:()=> 'official-key',fallback:()=>assert.fail('official pool still available'),
    fetchImpl:async (url,init)=>{
      assert.equal(new URL(url).hostname,'generativelanguage.googleapis.com');
      assert.equal(init.headers['x-goog-api-key'],'official-key');
      assert.equal(init.headers.Authorization,undefined);
      assert.equal(init.redirect,'error');
      if (!init.method) {
        listed++;
        return catalog([selected,'gemini-flash-latest',second,first,'gemini-3.8-flash-tts']);
      }
      const id=new URL(url).pathname.split('/').at(-1).split(':')[0];
      tried.push(id);
      assert.deepEqual(JSON.parse(init.body),{systemInstruction:{parts:[{text:'trusted'}]},contents:[{role:'user',parts:[{text:'user'}]}],
        generationConfig:{maxOutputTokens:4096,responseMimeType:'application/json',responseJsonSchema:schema}});
      return id===first ? quota() : generate();
    }});
  const initial=await turn(request);
  assert.deepEqual(initial,{output,actualProvider:GEMINI_OFFICIAL_PROVIDER,actualModel:second,
    usage:{inputTokens:55,cachedInputTokens:20,outputTokens:16,reasoningOutputTokens:7}});
  await turn(request);
  await turn({...request,model:second});
  assert.deepEqual(tried,[first,second,second,second]);
  assert.equal(listed,1);
  now+=124000;
  await turn(request);
  assert.equal(tried.at(-2),second);
  now+=2000;
  await turn(request);
  assert.equal(tried.at(-1),second);
  await turn({...request,model:first});
  assert.deepEqual(tried.slice(-2),[first,second]);
});

test('all exhausted uses exactly the selected ModelsNexus model with its own key, Claude never opens Google',async()=>{
  const calls=[];
  const fallback=options=>modelsNexusTurn(options,{readKey:family=>family+'-router-key',fetchImpl:async(url,init)=>{
    assert.equal(url,'https://modelsnexus.org/v1/chat/completions');
    calls.push({model:JSON.parse(init.body).model,key:init.headers.Authorization});
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(output)}}]});
  }});
  const turn=createGeminiFirstTurn({readKey:()=> 'google-key',fallback,fetchImpl:async (url,init)=>{
    assert.equal(init.headers['x-goog-api-key'],'google-key');
    if (!init.method) return catalog([first,second]);
    calls.push(new URL(url).pathname.split('/').at(-1).split(':')[0]);
    return url.includes(first) ? quota() : new Response('{}',{status:503});
  }});
  assert.deepEqual((await turn(request)).output,output);
  await turn(request);
  await turn({...request,model:'claude-sonnet-5'});
  assert.deepEqual(calls,[first,second,{model:selected,key:'Bearer gemini-router-key'},
    {model:selected,key:'Bearer gemini-router-key'},{model:'claude-sonnet-5',key:'Bearer claude-router-key'}]);
});

test('cancellation, safety filtering and invalid actions halt before a second provider sees the input',async()=>{
  const abort=new AbortController();
  let result;
  const fallback=()=>assert.fail('must not call ModelsNexus');
  const turn=createGeminiFirstTurn({readKey:()=> 'key',fallback,fetchImpl:async(_url,init)=>{
    if (!init.method) return catalog([first,second]);
    if (result==='abort') {abort.abort(); throw new Error('aborted');}
    return result==='safety' ? Response.json({promptFeedback:{blockReason:'SAFETY'}}) : generate(JSON.stringify({...output,action:'unadvertised'}));
  }});
  result='safety';
  await assert.rejects(turn(request),/未正常完成/);
  result='invalid';
  await assert.rejects(turn(request),/动作校验失败/);
  result='abort';
  await assert.rejects(turn({...request,signal:abort.signal}),{name:'AbortError'});
});

test('native Gemini translates images and text summaries and updates step metrics with actual provenance',async()=>{
  let calls=0;
  const metrics=[];
  const turn=createGeminiFirstTurn({readKey:()=> 'key',fallback:()=>assert.fail('official should serve'),fetchImpl:async (_url,init)=>{
    if (!init.method) return catalog([first]);
    const body=JSON.parse(init.body);
    if (++calls===1) {
      assert.deepEqual(body.contents[0].parts[1],{inlineData:{mimeType:'image/png',data:'AA=='}});
      assert.deepEqual(body.generationConfig,{maxOutputTokens:200});
      return generate('本机摘要');
    }
    return generate();
  }});
  assert.equal((await turn({...request,input:[...request.input,{type:'image',url:'data:image/png;base64,AA=='}],
    purpose:'compaction',maxTokens:200})).output,'本机摘要');
  const adapter=createModelsNexusAdapter({},turn,row=>metrics.push(row));
  const events=await Array.fromAsync(adapter.stream({model:selected,tools:[],messages:[]}));
  assert.equal(events.find(event=>event.type==='block-end').block.text,'ok');
  assert.equal(metrics[0].model,selected);
  assert.equal(metrics[0].actualModel,first);
  assert.equal(metrics[0].actualProvider,GEMINI_OFFICIAL_PROVIDER);
});

test('an unset key or disabled route leaves the configured fallback usable',async()=>{
  const fetchImpl=()=>assert.fail('must not open Google');
  const fallback=async arg=>arg.model;
  assert.equal(await createGeminiFirstTurn({fetchImpl,readKey:()=>'',fallback})(request),selected);
  assert.equal(await createGeminiFirstTurn({fetchImpl,enabled:()=>false,readKey:()=>assert.fail('must not read key'),fallback})(request),selected);
});
