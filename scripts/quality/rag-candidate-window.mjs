// First lookup only. All material is synthetic and both imported retrieval functions are local.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEventRecall } from '../../src/memory-search.js';
import { chooseFlashCandidates, chooseCompactFlashCandidates } from '../../src/memory-semantic.js';
import { ragCases } from './rag-cases.mjs';
import { digest } from './replay.mjs';

const topics = [
  '我把停电时列的检查清单重新誊了一遍', '这次排练纪要里的几行字还得核实',
  '我今天翻出了手册装订的那张询价记录', '我把风筝试飞的观察记在空白纸上',
  '我还想再看看水彩笔触的变化', '抽屉的保养说明我准备留给下次整理时用',
  '长跑活动的补给清单我带回来了', '乐队排练散场以后我留下来收谱子',
  '我把河边散步的照片按光线变化排过了', '我今天仔细检查了搬家时留下的清单',
  '关于志愿服务的安排我还有个小问题', '我把海报的修改意见先单独收起来了',
  '点餐前我看了一遍菜单上的过敏原提示', '我把借的几册图书按封面画风分开了',
  '剧场的换幕提示听得比昨天清楚', '我要给木船模型补几张制作过程照片',
  '我今天听见雨水滴在窗台上的节奏', '我的随身本还有好几页可以画速写',
  '我又把旧相册翻到了最前面', '上回去公园的时候我绕开了正在修的小路',
  '我顺手擦了擦书架侧面的灰', '最近我在看展览说明是怎么排版的',
  '食堂门口的队伍比上回短了些', '我跟着热身视频把动作做慢了一遍',
];
const openings = ['今天收拾东西时，','吃过午饭，','下午空下来，','整理周记时，','刚才，'];
const endings = ['。先记在这里。','。周末有空再细看。','。这件事还挺琐碎的。',
  '。我想等忙完再继续。','。有机会想聊聊这个经过。','。一想到这件事我就想拿出笔记本。'];
const noise = openings.flatMap(opening=>topics.flatMap(topic=>endings.map(ending=>opening+topic+ending)));
if (new Set(noise).size !== 720) throw Error('Unexpected synthetic distractor count');

export function inspectWindow(question, input, selector=chooseFlashCandidates) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'surfcore-window-'));
  const files = [];
  try {
    const groups = Map.groupBy(input, row=>new Date(row.at).toISOString().slice(0,7));
    for (const [month,rows] of groups) {
      const file = path.join(dir,month+'.jsonl');
      files.push(file);
      fs.writeFileSync(file,rows.toSorted((a,b)=>a.at-b.at).map(r=>JSON.stringify(r)).join('\n')+'\n',{flag:'wx'});
    }
    const reader=createEventRecall({dir});
    const opts={conversationKey:'group:301',actor:'888',crossConversation:false,limit:3};
    const baseline=reader.search(question.query,opts);
    const snapshot=reader.semanticSnapshot(question.query,opts);
    if (snapshot.rows.length !== input.length) throw Error('Fixture visibility mismatch');
    const {candidates}=selector(snapshot.rows,baseline,snapshot.query,{offset:0});
    const ids=candidates.map(r=>r.id);
    const ordered=snapshot.rows.toSorted((a,b)=>a.at-b.at).map(r=>r.id);
    return {candidates, snapshotQuery:snapshot.query, summary:{size:input.length,
      goldPositionOldestFirst:question.goldIds.length ? ordered.indexOf(question.goldIds[0])+1 : null,
      lexical:baseline.map(r=>r.id), candidates:ids, hits:question.goldIds.filter(id=>ids.includes(id)).length}};
  } finally {
    for (const file of files) if(fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(dir);
  }
}

export function* windowFixtures({unknownOnly=false}={}) {
  for (const category of unknownOnly ? ['unknown'] : ['paraphrase','update']) {
    const questions=ragCases.filter(c=>c.category===category);
    for (const [i,c] of questions.entries()) {
      const allowed=c.records.filter(r=>r.scope===c.scope && r.actor===c.actor && r.roleId===c.roleId && !r.sensitive);
      const envelope={key:'group:301',role:'human',kind:'msg',platform:'qq',sender:'合成用户',senderId:'888'};
      const base=allowed.map(r=>({...envelope,id:r.id,at:Date.parse(r.at),messageId:r.id,text:r.text}));
      const anchorAt=unknownOnly ? Date.UTC(2025,8,14,10) : base.find(r=>r.id===c.goldIds[0]).at;
      // Permute ten equally spaced target ages without using any model results.
      const decile=(i*7+3)%10;
      const earlier=36+72*decile;
      const expanded=noise.map((_,t)=>({...envelope,id:'N'+t,messageId:'N'+t,
        text:noise[(t*137+i*31+(category==='update'?19:0))%noise.length],
        at:anchorAt+(t-earlier+0.5)*3_600_000}));
      yield {c,base,expanded:[...base,...expanded]};
    }
  }
}

function main() {
  const rows=[];
  for (const {c,base,expanded} of windowFixtures()) {
    rows.push({id:c.id,category:c.category,query:c.query,gold:c.goldIds,
      before:inspectWindow(c,base,chooseCompactFlashCandidates).summary,
      after:inspectWindow(c,expanded,chooseCompactFlashCandidates).summary});
  }
  const counts=Object.fromEntries(['paraphrase','update'].map(category=>{
    const group=rows.filter(r=>r.category===category);
    return [category,Object.fromEntries(['before','after'].map(k=>[k,{
      questions:group.length,eligible:group.filter(r=>r[k].hits>0).length,
      minSize:Math.min(...group.map(r=>r[k].size)),maxSize:Math.max(...group.map(r=>r[k].size)),
      minWindow:Math.min(...group.map(r=>r[k].candidates.length)),maxWindow:Math.max(...group.map(r=>r[k].candidates.length)),
    }]))];
  }));
  const report={fixture:digest(ragCases),extra:noise.length,noiseHash:digest(noise),counts,rows};
  const dir=fileURLToPath(new URL('../../_backups/rag-experiments/',import.meta.url));
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'candidate-window-'+digest(report).slice(0,12)+'.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({file,counts}));
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) main();
