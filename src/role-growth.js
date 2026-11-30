import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { describePreferenceObservation, evidenceScene, groupTimeline, isPreferenceObservation,
  preferenceObservationEvidence, preferencePoint } from './memory-timeline.js';
import { effectivePreferencePoints, findEffectiveMemorySources } from './memory-source-index.js';
import { biliPreferenceCandidates, biliPreferenceHasSources, biliPreferenceSnapshot, biliPreferenceTopic,
  isBiliPreferenceProposal } from './bili-growth-evidence.js';
import { createMemorySourceAccess, hasRestrictedMemorySource, localOnlyMemory } from './memory-source-policy.js';
export { matchExpressionFeedback } from './expression-feedback.js';

const builtins = createRequire(import.meta.url);
const APPLICATION_ID = 0x53434752;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fileOf = dir => path.join(dir, 'role-growth.sqlite');
const sharedHabits = [
  { text:'先接住对方的感受，等对方愿意时再给建议。', cue:/先听我说|先别给建议|别急着给建议|先听我讲/u },
  { text:'一句能说清楚时就收住，给对方留下接话的空隙。', cue:/别老追问|别总反问|少问几个问题|别连着问/u },
  { text:'只在对方也懂这个梗时顺手接一句。', cue:/别硬玩梗|别硬接梗|这个梗看场合/u },
];
const shared = new Set(sharedHabits.map(item => item.text));
const sceneOK = key => /^(?:private|group):\d+$/u.test(key) || key === 'pet';
const cleanText = text => String(text || '').replace(/\s+/gu, ' ').trim();
const DAY = 24 * 60 * 60 * 1000;
const EXPRESSION_TRIAL_MS = 7 * DAY;
const EXPRESSION_FEEDBACK_MS = 2 * DAY;
const EXPRESSION_TRIAL_LIMIT = 64;
const EXPRESSION_DELIVERY_LIMIT = 12;
const expressionTemplates = new Map([
  ['correction', '对方明确纠正了事实或对象时，核对清楚后用一句话接住纠正，再继续这件事。'],
  ['banter', '对方明确是在开玩笑时，可以用一句短话接住。要是转为认真，就照实交流。'],
]);

export function matchExpressionCue(text) {
  const line = cleanText(text).replace(/[。！!.]+$/u, '');
  if (/^(?:不是[^，。；！？]{1,20}[，,]是[^。；！？]{1,35}|你(?:又)?认错人了|我刚才说的是[^。；！？]{1,35})$/u.test(line)) return 'correction';
  if (/^(?:开个玩笑|开玩笑的|跟你开个玩笑|逗你玩的|我在逗你玩)$/u.test(line)) return 'banter';
  return '';
}

function database(dir, write, run) {
  if (!dir || (!write && !fs.existsSync(fileOf(dir)))) return;
  if (write) fs.mkdirSync(dir, {recursive:true});
  const {DatabaseSync} = builtins('node:sqlite');
  const db = new DatabaseSync(fileOf(dir), {readOnly:!write});
  try {
    db.exec('PRAGMA busy_timeout=1000');
    if (write) db.exec('BEGIN IMMEDIATE');
    const app = db.prepare('PRAGMA application_id').get().application_id;
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (app !== APPLICATION_ID || version !== 1) {
      const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1").get();
      if (!write || app !== 0 || version !== 0 || existing) throw Error('成长库版本不匹配，保留原档');
      db.exec('PRAGMA application_id='+APPLICATION_ID+'; PRAGMA user_version=1');
    }
    if (write) {
      db.exec(`CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, role TEXT, epoch INTEGER, scope TEXT, scene TEXT, text TEXT, refs TEXT, base TEXT, status TEXT, nonce TEXT, expires INTEGER, created INTEGER);
        CREATE INDEX IF NOT EXISTS proposals_decided_evidence ON proposals(role,base,scope,scene,text,refs)
          WHERE status IN ('applied','reverted','rejected');
        CREATE TABLE IF NOT EXISTS actions(id TEXT, action TEXT, actor TEXT, message TEXT, at INTEGER, PRIMARY KEY(actor,message));
        CREATE TABLE IF NOT EXISTS owner_sources(ref TEXT PRIMARY KEY, scene TEXT, text TEXT);
        CREATE TABLE IF NOT EXISTS uses(source TEXT, scene TEXT, turn TEXT, kind TEXT, at INTEGER, PRIMARY KEY(source,scene,turn,kind));
        CREATE TABLE IF NOT EXISTS expression_trials(id TEXT PRIMARY KEY, role TEXT NOT NULL, epoch INTEGER NOT NULL,
          base TEXT NOT NULL, scene TEXT NOT NULL, peer TEXT NOT NULL, cue TEXT NOT NULL, created INTEGER NOT NULL,
          stopped INTEGER, proposal TEXT UNIQUE, template TEXT);
        CREATE INDEX IF NOT EXISTS expression_trials_subject ON expression_trials(role,epoch,base,scene,peer);
        CREATE INDEX IF NOT EXISTS expression_trials_decision ON expression_trials(role,base,scene,peer,cue,epoch DESC);
        CREATE TABLE IF NOT EXISTS expression_deliveries(trial TEXT NOT NULL, trigger TEXT NOT NULL, reply TEXT NOT NULL,
          sent INTEGER NOT NULL, positive TEXT, positive_at INTEGER, negative TEXT, negative_at INTEGER,
          PRIMARY KEY(trial,reply), UNIQUE(trial,trigger));
        CREATE INDEX IF NOT EXISTS expression_deliveries_confirmations ON expression_deliveries(trial,positive)
          WHERE positive IS NOT NULL;
        CREATE TABLE IF NOT EXISTS expression_feedback_withdrawals(role TEXT NOT NULL, scene TEXT NOT NULL,
          peer TEXT NOT NULL, message TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(role,scene,peer,message));`);
    }
    const result = run(db);
    if (write) db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

function binding(role, dir) {
  if (!role?.id || !role.dir || !Number.isSafeInteger(role.epoch) ||
      path.resolve(role.dir, 'memory') !== path.resolve(dir)) throw Error('需要当前角色与代次');
  return digest(fs.readFileSync(path.join(role.dir, 'persona.md'), 'utf8'));
}

export function withRoleGrowthStore(dir, role, write, run, { existing = false } = {}) {
  if (existing && !fs.existsSync(fileOf(dir))) return;
  const base = binding(role, dir);
  return database(dir, write, db => run(db, base));
}

function decidedProposal(db, roleId, base, { scope, scene, text, refs }) {
  return db.prepare(`SELECT id,status FROM proposals
    WHERE role=? AND base=? AND scope=? AND scene=? AND text=? AND refs=?
    AND status IN ('applied','reverted','rejected') ORDER BY epoch DESC,created DESC,id LIMIT 1`)
    .get(roleId,base,scope,scene,text,refs);
}

function insertProposal(db, role, base, {scene, scope=scene, text, refs}, now, {ownerAuthored=false, trialId, biliPreference=false} = {}) {
  text = cleanText(text);
  const trialScope = trialId && scope === 'expression:' + trialId;
  const rolePreference=biliPreference && isBiliPreferenceProposal({scene,scope,text});
  if ((!sceneOK(scene) && !rolePreference) || !(trialScope || scope === scene || (scope === 'shared' && (shared.has(text) || ownerAuthored || rolePreference))) ||
      !text || text.length > 160 || !Array.isArray(refs) || !refs.length || refs.length > 8 ||
      refs.some(ref => typeof ref !== 'string' || !ref || ref.length > 200)) throw Error('候选必须有有效的场合、内容与来源');
  refs = [...new Set(refs)].sort();
  const serializedRefs = JSON.stringify(refs);
  if (!trialScope) {
    const decided = decidedProposal(db,role.id,base,{scope,scene,text,refs:serializedRefs});
    if (decided) return {id:decided.id, status:decided.status};
  }
  const id = digest([role.id,role.epoch,base,scope,scene,text,refs]).slice(0,16);
  if (!db.prepare('SELECT 1 FROM proposals WHERE id=?').get(id)) {
    if (!trialScope && db.prepare("SELECT count(*) AS n FROM proposals WHERE status IN ('pending','approved') AND epoch=? AND scope NOT LIKE 'expression:%'").get(role.epoch).n >= 120)
      throw Error('待审队列已满，请主人先处理现有条目');
    db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,role.id,role.epoch,scope,scene,text,serializedRefs,base,'pending','',0,now);
  }
  return {id, status:db.prepare('SELECT status FROM proposals WHERE id=?').get(id).status};
}

export function proposeHabit(dir, role, input, now=Date.now()) {
  const base = binding(role, dir);
  return database(dir,true, db => insertProposal(db,role,base,input,now));
}

const validRef = value => typeof value === 'string' && /^[A-Za-z0-9.+:_-]{1,80}$/.test(value);

function expressionSubject(scene, peer) {
  if (typeof peer !== 'string' || !/^\d{1,20}$/u.test(peer)) return false;
  const match = /^(group|private):(\d{1,20})$/u.exec(scene);
  return Boolean(match && (match[1] === 'group' || match[2] === peer));
}

function expressionTrialId(role, base, {scene, peer, cue}) {
  return digest([role.id, role.epoch, base, scene, peer, cue]);
}

function expressionTablesReady(db) {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='expression_trials'").get());
}

function expressionTrial(db, id) {
  return db.prepare(`SELECT t.*, p.status FROM expression_trials t LEFT JOIN proposals p ON p.id=t.proposal
    WHERE t.id=?`).get(id);
}

function expressionDecision(db, role, base, {scene, peer, cue}) {
  // Decisions belong to the role and persona baseline; individual rounds still belong to an epoch.
  return db.prepare(`SELECT t.*, p.status, p.text AS approved_text, p.refs AS approved_refs FROM expression_trials t
    LEFT JOIN proposals p ON p.id=t.proposal AND p.role=t.role AND p.epoch=t.epoch AND p.base=t.base
      AND p.scene=t.scene AND p.scope='expression:'||t.id
    WHERE t.role=? AND t.base=? AND t.scene=? AND t.peer=? AND t.cue=? AND t.epoch<=?
    AND (t.stopped IS NOT NULL OR p.status IN ('applied','reverted','rejected')) ORDER BY t.epoch DESC LIMIT 1`)
    .get(role.id,base,scene,peer,cue,role.epoch);
}

const validExpressionText = text => typeof text === 'string' && text.length > 0 && text.length <= 160 && cleanText(text) === text;
const expressionIsApplied = decision => decision?.status === 'applied' && decision.stopped === null &&
  validExpressionText(decision.approved_text) && (decision.template == null || decision.template === decision.approved_text);
const expressionExpired = (trial, now) => now - trial.created >= EXPRESSION_TRIAL_MS;

function expressionPhase(trial, decision, now) {
  if (decision) return expressionIsApplied(decision) ? 'applied' : '';
  if (!trial) return 'trial';
  if (trial.stopped !== null || now < trial.created) return '';
  if (!trial.proposal || (['pending','approved'].includes(trial.status) &&
      (trial.template == null || expressionExpired(trial,now)))) return 'trial';
  return '';
}

function expressionBudgetAvailable(db, role, base, trial, now) {
  if (trial && !expressionExpired(trial,now)) {
    return trial.template == null || db.prepare('SELECT count(*) AS n FROM expression_deliveries WHERE trial=? AND sent>=?')
      .get(trial.id,trial.created).n < EXPRESSION_DELIVERY_LIMIT;
  }
  return db.prepare(`SELECT count(*) AS n FROM expression_trials t LEFT JOIN proposals p ON p.id=t.proposal
    WHERE t.role=? AND t.epoch=? AND t.base=? AND t.stopped IS NULL AND t.created>?
      AND (t.proposal IS NULL OR p.status IN ('pending','approved'))`)
    .get(role.id,role.epoch,base,now - EXPRESSION_TRIAL_MS).n < EXPRESSION_TRIAL_LIMIT;
}

function expressionRule(db, dir, role, base, subject, trial, now) {
  const decision = expressionDecision(db,role,base,subject);
  const phase = expressionPhase(trial,decision,now);
  if (!phase) return null;
  if (phase === 'applied' && !expressionProof(db,dir,decision,decision.approved_refs)) return null;
  const rule = phase === 'applied' ? decision.approved_text :
    (trial && !expressionExpired(trial,now) ? trial.template : null) ?? expressionTemplates.get(subject.cue);
  return validExpressionText(rule) ? { phase, rule } : null;
}

// Read-only selection. The same role/peer/cue is checked again at actual delivery.
export function selectExpressionTrial(dir, role, {scene, peer, cue, triggerId} = {}, now=Date.now()) {
  if (!expressionSubject(scene,peer) || !expressionTemplates.has(cue) || !validRef(triggerId)) return null;
  try {
    const base = binding(role,dir);
    const id = expressionTrialId(role,base,{scene,peer,cue});
    const candidate = database(dir,false,db => {
      if (!expressionTablesReady(db)) return undefined;
      const trial = expressionTrial(db,id);
      if (scopedExpressionEvidence(db,{role:role.id,epoch:role.epoch,base,scene,peer},[triggerId,triggerId])) return null;
      const pick = expressionRule(db,dir,role,base,{scene,peer,cue},trial,now);
      return pick?.phase === 'trial' && !expressionBudgetAvailable(db,role,base,trial,now) ? null : pick;
    });
    const pick = candidate === undefined ? {phase:'trial',rule:expressionTemplates.get(cue)} : candidate;
    return pick ? {cue,phase:pick.phase,text:pick.phase === 'trial' ? pick.rule : '',rule:pick.rule,version:digest(pick.rule)} : null;
  } catch { return null; }
}

function scopedExpressionEvidence(db, {role,epoch,base,scene,peer}, refs) {
  return db.prepare(`SELECT 1 FROM expression_deliveries d JOIN expression_trials t ON t.id=d.trial
    WHERE t.role=? AND t.epoch<=? AND t.base=? AND t.scene=? AND t.peer=?
      AND (d.trigger IN (?,?) OR d.reply IN (?,?) OR d.positive IN (?,?) OR d.negative IN (?,?)) LIMIT 1`)
    .get(role,epoch,base,scene,peer,...refs,...refs,...refs,...refs);
}

export function recordExpressionDelivery(dir, role, {scene, peer, cue, triggerId, replyId, version} = {}, now=Date.now()) {
  if (!expressionSubject(scene,peer) || !expressionTemplates.has(cue) || !validRef(triggerId)
    || !validRef(replyId) || triggerId === replyId || !Number.isSafeInteger(now) || now <= 0) return false;
  const base = binding(role,dir);
  const id = expressionTrialId(role,base,{scene,peer,cue});
  return database(dir,true,db => {
    const existing = expressionTrial(db,id);
    const pick = expressionRule(db,dir,role,base,{scene,peer,cue},existing,now);
    if (!pick || (version !== undefined && version !== digest(pick.rule)) ||
      scopedExpressionEvidence(db,{role:role.id,epoch:role.epoch,base,scene,peer},[triggerId,replyId])) return false;
    if (pick.phase === 'trial' && !expressionBudgetAvailable(db,role,base,existing,now)) return false;
    if (!db.prepare("SELECT 1 FROM pragma_table_info('expression_trials') WHERE name='template'").get()) {
      db.exec('ALTER TABLE expression_trials ADD COLUMN template TEXT');
    }
    if (!existing) {
      db.prepare('INSERT INTO expression_trials(id,role,epoch,base,scene,peer,cue,created,template) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id,role.id,role.epoch,base,scene,peer,cue,now,pick.rule);
    } else if (pick.phase === 'trial' && (expressionExpired(existing,now) || existing.template == null)) {
      // Legacy deliveries don't identify a rule. Keep their IDs, but obtain new evidence.
      if (db.prepare('SELECT 1 FROM expression_deliveries WHERE trial=? AND sent>=? LIMIT 1').get(id,now)) return false;
      if (existing.proposal) db.prepare("UPDATE proposals SET status='expired',nonce='',expires=0 WHERE id=?").run(existing.proposal);
      db.prepare('UPDATE expression_trials SET created=?,proposal=NULL,template=? WHERE id=?').run(now,pick.rule,id);
    }
    return db.prepare('INSERT INTO expression_deliveries(trial,trigger,reply,sent) VALUES(?,?,?,?)')
      .run(id,triggerId,replyId,now).changes === 1;
  });
}

const expressionPolicies = new Map();

function expressionSources(dir, db, { role, scene, peer }) {
  const policy=expressionPolicies.get(dir) ?? createMemorySourceAccess(path.join(dir,'memory-card.json'));
  expressionPolicies.delete(dir);
  expressionPolicies.set(dir,policy);
  if (expressionPolicies.size>8) expressionPolicies.delete(expressionPolicies.keys().next().value);
  const access=policy();
  const table=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expression_feedback_withdrawals'").get();
  const recalled=table && db.prepare('SELECT 1 FROM expression_feedback_withdrawals WHERE role=? AND scene=? AND peer=? AND message=?');
  return ({trigger,reply,positive})=>access.available && !recalled?.get(role,scene,peer,positive) &&
    [trigger,reply,positive].every(messageId=>!hasRestrictedMemorySource(access.refs,{key:scene,messageId}));
}

function positiveExpressionEvidence(db, dir, trial) {
  const candidates=db.prepare(`SELECT trigger,reply,sent,positive,positive_at FROM expression_deliveries
    WHERE trial=? AND sent>=? AND positive IS NOT NULL ORDER BY positive_at,reply`).all(trial.id,trial.created);
  return candidates.length ? candidates.filter(expressionSources(dir,db,trial)).slice(0,2) : candidates;
}

const expressionEvidenceRef = ({trigger,reply,positive}) => 'expression:' + digest([trigger,reply,positive]);

function expressionProof(db, dir, trial, serializedRefs) {
  try {
    const refs=JSON.parse(serializedRefs);
    const confirmations=positiveExpressionEvidence(db,dir,trial);
    if (confirmations.length===2 && Array.isArray(refs) && new Set(refs).size===2 && refs.length===2 &&
        confirmations.every(row=>refs.includes(expressionEvidenceRef(row)))) return confirmations;
  } catch { /* A damaged receipt cannot authorize an expression rule. */ }
  return null;
}

export function recordExpressionFeedbackWithdrawal(dir, role, {scene, peer, feedbackId}={}, now=Date.now()) {
  if (!expressionSubject(scene,peer) || !validRef(feedbackId) || !Number.isSafeInteger(now) || now<=0) return false;
  const known=db=>expressionTablesReady(db) && db.prepare(`SELECT 1 FROM expression_trials t JOIN expression_deliveries d ON d.trial=t.id
      WHERE t.role=? AND t.epoch<=? AND t.scene=? AND t.peer=? AND d.positive=? LIMIT 1`)
      .get(role.id,role.epoch,scene,peer,feedbackId);
  if (!withRoleGrowthStore(dir,role,false,known,{existing:true})) return false;
  return Boolean(withRoleGrowthStore(dir,role,true,db=>known(db) &&
    db.prepare('INSERT OR IGNORE INTO expression_feedback_withdrawals VALUES(?,?,?,?,?)')
      .run(role.id,scene,peer,feedbackId,now).changes===1,{existing:true}));
}

export function recordExpressionFeedback(dir, role, {scene, peer, replyId, feedbackId, verdict} = {}, now=Date.now()) {
  const unchanged = {changed:false};
  if (!expressionSubject(scene,peer) || !validRef(replyId) || !validRef(feedbackId) || replyId === feedbackId
    || !['positive','negative'].includes(verdict) || !Number.isSafeInteger(now) || now <= 0) return unchanged;
  const base = binding(role,dir);
  if (!fs.existsSync(fileOf(dir))) return unchanged;
  return database(dir,true,db => {
    const row = db.prepare(`SELECT t.*,p.status,d.trigger,d.reply,d.sent,d.positive,d.negative FROM expression_trials t
      JOIN expression_deliveries d ON d.trial=t.id LEFT JOIN proposals p ON p.id=t.proposal
      WHERE t.role=? AND t.epoch=? AND t.base=? AND t.scene=? AND t.peer=? AND d.reply=? AND d.sent>=t.created`)
      .get(role.id,role.epoch,base,scene,peer,replyId);
    if (!row || row.stopped !== null || ['rejected','reverted'].includes(row.status)
      || now < row.sent || now - row.sent > EXPRESSION_FEEDBACK_MS
      || scopedExpressionEvidence(db,row,[feedbackId,feedbackId])) return unchanged;
    const decision = expressionDecision(db,role,base,row);
    if (decision && !expressionIsApplied(decision)) return unchanged;
    if (verdict === 'negative') {
      db.prepare('UPDATE expression_deliveries SET negative=?,negative_at=? WHERE trial=? AND reply=?')
        .run(feedbackId,now,row.id,replyId);
      db.prepare('UPDATE expression_trials SET stopped=? WHERE id=?').run(now,row.id);
      if (row.proposal || decision?.proposal) db.prepare(`UPDATE proposals SET status=CASE WHEN status='applied' THEN 'reverted' ELSE 'rejected' END,
        nonce='',expires=0 WHERE id IN (?,?)`).run(row.proposal,decision?.proposal ?? null);
      return {changed:true, stopped:true};
    }
    if (decision || row.positive || row.proposal || !validExpressionText(row.template) || expressionExpired(row,now)) return unchanged;
    if (!expressionSources(dir,db,row)({...row,positive:feedbackId})) return unchanged;
    db.prepare('UPDATE expression_deliveries SET positive=?,positive_at=? WHERE trial=? AND reply=?')
      .run(feedbackId,now,row.id,replyId);
    const confirmed = positiveExpressionEvidence(db,dir,row);
    if (confirmed.length < 2) return {changed:true};
    const refs = confirmed.map(expressionEvidenceRef);
    const proposal = insertProposal(db,role,base,{scene,scope:'expression:'+row.id,
      text:row.template,refs},now,{trialId:row.id});
    db.prepare('UPDATE expression_trials SET proposal=? WHERE id=?').run(proposal.id,row.id);
    return {changed:true, proposal};
  });
}

const ownSource = ref => ref.startsWith('owner:');
const sourceSnapshot = (row,records) => isBiliPreferenceProposal(row) ? biliPreferenceSnapshot(records) : records.map(record=>record.text);
const appliedSourceProof = (row,refs,records) => digest([refs,sourceSnapshot(row,records)]);
const observationProof = (refs, observation) => 'preference:' + digest([refs,observation]);
const usableGrowthSource = (record,scene) => record && evidenceScene(record) === scene && !localOnlyMemory(record);

function visibleAppliedProposals(dir, rows) {
  const inputs = rows.flatMap(row => {
    try {
      const refs = JSON.parse(row.refs);
      return Array.isArray(refs) && refs.length > 0 && refs.length <= 8 && refs.every(ref => typeof ref === 'string' && ref)
        ? [{row,refs:refs.filter(ref => !ownSource(ref))}] : [];
    } catch { return []; }
  });
  const refs = [...new Set(inputs.flatMap(input => input.refs))];
  let byId = new Map();
  if (refs.length) {
    const paths = {dir,json:path.join(dir,'memory-card.json'),fullJsonl:path.join(dir,'memory-card-full.jsonl')};
    try { byId = findEffectiveMemorySources(paths,refs,{boundedArchive:true}); }
    catch { /* Direct owner instructions have their own approval evidence. */ }
  }
  return inputs.flatMap(({row,refs}) => {
    const biliPreference=isBiliPreferenceProposal(row);
    const personalObservation=isPreferenceObservation(row) && refs.length > 0;
    if (!refs.length) return biliPreference ? [] : [row];
    const records = refs.map(id => byId.get(id));
    if (!records.every(record => usableGrowthSource(record,row.scene)) ||
        (biliPreference && !biliPreferenceHasSources(row.text,records))) return [];
    const observation = personalObservation ? preferenceObservationEvidence(row,records) : null;
    if (personalObservation && !observation) return [];
    if (row.nonce) {
      const proof = observation && row.nonce.startsWith('preference:') ? observationProof(refs,observation)
        : appliedSourceProof(row,refs,records);
      if (row.nonce !== proof) return [];
    }
    return observation ? [{...row,observation}] : [row];
  });
}

export function growthBlock(dir, scene, {role, peer, cue, observationPeer} = {}) {
  try {
    const rows = database(dir,false, db => {
      const base = digest(fs.readFileSync(path.join(dir,'..','persona.md'),'utf8'));
      const general = visibleAppliedProposals(dir,db.prepare(
        "SELECT text,scope,scene,refs,nonce FROM proposals WHERE status='applied' AND base=? AND (scope='shared' OR scope=?) ORDER BY created DESC,id LIMIT 10"
      ).all(base,scene));
      if (role?.id && role.dir && Number.isSafeInteger(role.epoch) && path.resolve(role.dir,'memory') === path.resolve(dir) && expressionSubject(scene,peer)
        && expressionTemplates.has(cue) && expressionTablesReady(db)) {
        const decision = expressionDecision(db,role,base,{scene,peer,cue});
        if (expressionIsApplied(decision) && expressionProof(db,dir,decision,decision.approved_refs) &&
            !general.some(row => row.text === decision.approved_text)) {
          general.push({text:decision.approved_text});
        }
      }
      return general;
    }) || [];
    const lines = rows.flatMap(row => {
      if (!row.observation) return [row.text];
      if (scene === 'pet') return [describePreferenceObservation(row.observation,'主人')];
      if (scene === 'private:' + row.observation.entity) return [describePreferenceObservation(row.observation,'当前对话的对方')];
      if (scene.startsWith('group:') && observationPeer === row.observation.entity) {
        return [describePreferenceObservation(row.observation,'本轮来信者')];
      }
      return [];
    });
    return lines.length ? '【已确认的习惯与观察】\n' + lines.map(text => '· ' + text).join('\n') : '';
  } catch { return ''; }
}

export function approvedBiliPreferenceTopics(dir,role) {
  try {
    const base=binding(role,dir);
    const rows=database(dir,false,db=>visibleAppliedProposals(dir,db.prepare(
      "SELECT text,scope,scene,refs,nonce FROM proposals WHERE role=? AND base=? AND status='applied' AND scene='bili' AND scope='shared'"
    ).all(role.id,base).filter(isBiliPreferenceProposal))) ?? [];
    return [...new Set(rows.map(row=>biliPreferenceTopic(row.text)))].sort();
  } catch { return []; }
}

export function addMemoryUses(dir, sources, {scene,turn,kind}, now=Date.now()) {
  if (!sources.length || !sceneOK(scene) || !turn || !['retrieved','quoted'].includes(kind)) return;
  database(dir,true, db => {
    const insert = db.prepare('INSERT OR IGNORE INTO uses VALUES(?,?,?,?,?)');
    const identity = digest(turn);
    for (const source of sources) insert.run(String(source),scene,identity,kind,now);
  });
}

export function applyRecallFeedback(dir, records) {
  if (!fs.existsSync(fileOf(dir))) return false;
  return database(dir,false, db => {
    const query = db.prepare('SELECT kind,count(*) AS n FROM uses WHERE source=? AND scene=? GROUP BY kind');
    let changed = false;
    for (const record of records) {
      if (!record.sourceId || !record.conversationKey) continue;
      const counts = Object.fromEntries(query.all(record.sourceId,record.conversationKey).map(r => [r.kind,r.n]));
      if (counts.withdrawn) {
        counts.verified = Math.max(0,(counts.verified || 0)-counts.withdrawn);
        delete counts.withdrawn;
      }
      if ((record.useCounts || Object.keys(counts).length) && JSON.stringify(record.useCounts) !== JSON.stringify(counts)) {
        record.useCounts = counts;
        changed = true;
      }
    }
    return changed;
  });
}

// Only authored declarations produce timeline entries. Alias/name collisions between people
// and copied remarks about a third person never become a change in someone's preference.
export function preferenceTimelines(records, paths) {
  const points=paths ? effectivePreferencePoints(paths,records) : records.filter(r=>r.sourceId && !localOnlyMemory(r)).map(preferencePoint);
  return groupTimeline(points);
}

export function stageObservations(paths, role, records) {
  if (!role || path.resolve(role.dir,'memory') !== path.resolve(paths.dir)) return;
  const candidates=[];
  for (const timeline of preferenceTimelines(records, paths)) {
    const text = describePreferenceObservation(timeline);
    if (text) candidates.push({scene:timeline.scene, text, refs:[timeline.entries[0].ref,timeline.entries.at(-1).ref]});
  }
  const ownerRefs=records.flatMap(record=>['pet-owner','qq-owner'].includes(record.source) && record.sourceId &&
    sharedHabits.some(habit=>habit.cue.test(record.text)) ? [record.sourceId] : []);
  for (const record of findEffectiveMemorySources(paths,ownerRefs,{boundedArchive:true}).values()) {
    const scene=evidenceScene(record);
    if (!sceneOK(scene) || !usableGrowthSource(record,scene) || record.isSelf || !record.sourceId ||
        !['pet-owner','qq-owner'].includes(record.source)) continue;
    const habit=sharedHabits.find(item=>item.cue.test(record.text));
    if (habit) candidates.push({scene, scope:'shared', text:habit.text, refs:[record.sourceId]});
  }
  const videoPreferences=biliPreferenceCandidates(records,refs=>findEffectiveMemorySources(paths,refs,{boundedArchive:true}));
  candidates.push(...videoPreferences);
  if (!candidates.length) return;
  const base = binding(role,paths.dir);
  database(paths.dir,true, db => {
    const existingPreference=db.prepare(`SELECT 1 FROM proposals WHERE role=? AND base=? AND scope='shared' AND scene='bili' AND text=?
      AND (status='applied' OR (epoch=? AND status IN ('pending','approved'))) LIMIT 1`);
    for (const candidate of candidates) {
      if (db.prepare("SELECT count(*) AS n FROM proposals WHERE status IN ('pending','approved') AND epoch=? AND scope NOT LIKE 'expression:%'").get(role.epoch).n >= 120) break;
      const biliPreference=isBiliPreferenceProposal(candidate);
      if (biliPreference && existingPreference.get(role.id,base,candidate.text,role.epoch)) continue;
      insertProposal(db,role,base,candidate,Date.now(),{biliPreference});
    }
  });
}

function expressionProposalMatches(row, trial) {
  if (!trial || trial.proposal !== row.id || row.scope !== 'expression:' + trial.id ||
      trial.role !== row.role || trial.epoch !== row.epoch || trial.base !== row.base || trial.scene !== row.scene ||
      !validExpressionText(row.text)) return false;
  return trial.template == null || trial.template === row.text;
}

function ownerProposalView(row, destination, trial) {
  const scopedTrial = row.scope.startsWith('expression:');
  const scope = scopedTrial ? `${row.scene}（当事人与语境限定）` : row.scope;
  const canSeeSource = row.scene === destination && !scopedTrial;
  const isTemplate = (row.scope === 'shared' && shared.has(row.text))
    || isBiliPreferenceProposal(row)
    || (scopedTrial && expressionProposalMatches(row,trial));
  const count = JSON.parse(row.refs).length;
  return {scope, canSeeSource, text:canSeeSource || isTemplate ? row.text : `来源场合的调整（${count} 条已登记依据）`};
}

export function ownerGrowthCommand({dir,role,owner,sender,key,message,command,resolveEvidence,currentRole=()=>role,now=Date.now()}) {
  if (!owner || !sender || String(owner) !== String(sender) || key !== 'private:'+owner || !message) throw Error('需要主人私聊原消息');
  const base = binding(role,dir);
  const checkRole = () => {
    const active = currentRole();
    if (active?.id !== role.id || active.epoch !== role.epoch || binding(active,dir) !== base) throw Error('执行时角色或基础人格已变化');
  };
  const [,op='list',id='',ticket=''] = command.trim().split(/\s+/);
  return database(dir,true,db => {
    if (op === 'propose') {
      const match = /^\/growth\s+propose\s+(shared|here)\s+(.+)$/u.exec(command.trim());
      if (!match) throw Error('用法 /growth propose shared 或 here，再写一条人格或表达调整');
      const scope = match[1] === 'shared' ? 'shared' : key;
      const text = cleanText(match[2]), ref = 'owner:'+digest([key,message]).slice(0,32);
      const existing = db.prepare('SELECT text FROM owner_sources WHERE ref=?').get(ref);
      if (existing && existing.text !== text) throw Error('指令来源已被使用');
      const proposal = insertProposal(db,role,base,{scene:key,scope,text,refs:[ref]},now,{ownerAuthored:true});
      db.prepare('INSERT OR IGNORE INTO owner_sources VALUES(?,?,?)').run(ref,key,text);
      checkRole();
      if (['applied','reverted','rejected'].includes(proposal.status)) {
        return '这条依据已有决定，请查看 /growth verify '+proposal.id;
      }
      return '提案 '+proposal.id+'，请先预览 /growth preview '+proposal.id;
    }
    const expressionProposal = db.prepare('SELECT * FROM expression_trials WHERE proposal=?');
    if (op === 'list') return db.prepare(`SELECT p.id,p.status,p.scope,p.scene,p.text,p.refs,p.role,p.epoch,p.base FROM proposals p
      LEFT JOIN expression_trials t ON t.proposal=p.id WHERE p.role=? AND (p.epoch=? OR p.status='applied')
      AND p.status NOT IN ('reverted','rejected','expired')
      AND (p.scope NOT LIKE 'expression:%' OR p.status='applied' OR t.created>?)
      AND (p.status NOT IN ('pending','approved') OR p.scope LIKE 'expression:%' OR NOT EXISTS (
        SELECT 1 FROM proposals d WHERE d.role=p.role AND d.base=p.base AND d.scope=p.scope AND d.scene=p.scene
        AND d.text=p.text AND d.refs=p.refs AND d.status IN ('applied','reverted','rejected')
      )) ORDER BY p.created DESC LIMIT 12`)
      .all(role.id,role.epoch,now - EXPRESSION_TRIAL_MS)
      .map(row => {
        const trial=row.scope.startsWith('expression:') ? expressionProposal.get(row.id) : null;
        const view=ownerProposalView(row,key,trial);
        const evidenceMissing=trial && (!expressionProposalMatches(row,trial) || !expressionProof(db,dir,trial,row.refs));
        return row.id+' '+(evidenceMissing?'inactive-evidence':row.status)+' ['+view.scope+'] '+view.text;
      }).join('\n') || '没有待处理的成长记录。';
    const row=db.prepare('SELECT * FROM proposals WHERE id=? AND role=?').get(id,role.id);
    if (!row) throw Error('找不到此角色的提案');
    const trial = row.scope.startsWith('expression:') ? expressionProposal.get(id) : null;
    const view = ownerProposalView(row,key,trial);
    const earlierDecision = ['pending','approved'].includes(row.status) && !row.scope.startsWith('expression:')
      ? decidedProposal(db,row.role,row.base,row) : null;
    if (op === 'verify') {
      if (earlierDecision) return 'inactive-evidence-decided ['+view.scope+'] '+view.text;
      if (trial && ['pending','approved'].includes(row.status) && expressionExpired(trial,now)) return 'expired ['+view.scope+'] '+view.text;
      if (trial && ['pending','approved'].includes(row.status) && !validExpressionText(trial.template)) return 'inactive-evidence ['+view.scope+'] '+view.text;
      const decision = row.status === 'applied' && trial ? expressionDecision(db,role,base,trial) : null;
      const status = row.status === 'applied' && row.base !== base ? 'inactive-base-changed'
        : row.status === 'applied' && trial && (!expressionIsApplied(decision) || decision.proposal !== row.id)
          ? 'inactive-superseded'
          : (trial && ['pending','approved','applied'].includes(row.status) && !expressionProof(db,dir,trial,row.refs)) ||
            (row.status === 'applied' && !trial && !visibleAppliedProposals(dir,[row]).length)
            ? 'inactive-evidence' : row.status;
      return status+' ['+view.scope+'] '+view.text;
    }
    if (!['preview','approve','apply','rollback','reject'].includes(op)) throw Error('使用 list、preview、approve、apply、verify、reject 或 rollback');
    if (db.prepare('SELECT 1 FROM actions WHERE actor=? AND message=?').get(String(owner),String(message))) throw Error('这条主人指令已处理');
    if (op !== 'rollback' && (row.epoch !== role.epoch || row.base !== base)) throw Error('提案的角色代次或基础人设已变化，请重新提议');
    if (earlierDecision && ['preview','approve','apply'].includes(op)) throw Error('相同的来源已有决定，请查看 /growth verify '+earlierDecision.id);
    const set=db.prepare('UPDATE proposals SET status=?,nonce=?,expires=? WHERE id=?');
    let response;
    if (op === 'preview' || op === 'approve' || op === 'apply') {
      const refs = JSON.parse(row.refs);
      let proof, explanation;
      let appliedProof = '';
      if (row.scope.startsWith('expression:')) {
        if (!expressionProposalMatches(row,trial) || trial.stopped !== null || expressionExpired(trial,now)) throw Error('试行已结束或依据已失效');
        if (!validExpressionText(trial.template)) throw Error('旧试行未记录实际采用的规则，需要按现行规则重新取证');
        const decision = expressionDecision(db,role,base,trial);
        if (decision && decision.proposal !== row.id) throw Error('此会话的表达习惯已有采纳或停止决定');
        const confirmations = expressionProof(db,dir,trial,row.refs);
        if (!confirmations) {
          throw Error('试行缺少两次独立肯定');
        }
        proof = digest([owner,refs,confirmations,row.text]);
        explanation = '两条不同回合的当事人引用确认';
      } else {
        const personal = refs.filter(ownSource);
        const external = refs.filter(ref => !ownSource(ref));
        const sources = personal.map(ref => db.prepare('SELECT text FROM owner_sources WHERE ref=? AND scene=?').get(ref,row.scene)).filter(Boolean);
        const observed = external.length ? resolveEvidence(external,row.scene).filter(record=>usableGrowthSource(record,row.scene)) : [];
        sources.push(...observed);
        if (sources.length !== refs.length) throw Error('来源暂未归档或不可见，稍后重试');
        if (isBiliPreferenceProposal(row) && !biliPreferenceHasSources(row.text,sources)) throw Error('选片偏好需要两次不同视频的本人取样和感想');
        const personalObservation = isPreferenceObservation(row) && external.length > 0;
        const observation = personalObservation ? preferenceObservationEvidence(row,observed) : null;
        if (personalObservation && !observation) throw Error('原发言人、话题或日期已变化，请重新预览新的待审观察');
        if (external.length) appliedProof = observation ? observationProof(external,observation) : appliedSourceProof(row,external,observed);
        proof = digest([owner,refs,observation || sourceSnapshot(row,sources)]);
        explanation = view.canSeeSource ? sources.map(s => cleanText(s.text).slice(0,80)).join(' / ')
          : `${sources.length} 条已核对的场合来源`;
      }
      if (op === 'preview') {
        if (!['pending','approved'].includes(row.status)) throw Error('只可预览待处理提案');
        const nonce = randomBytes(8).toString('hex');
        set.run('pending',digest([role.epoch,proof,nonce]),now+10*60000,id);
        response = '新增 ['+view.scope+'] '+view.text+'\n依据：'+explanation+'\n确认请发 /growth approve '+id+' '+nonce;
      } else if (op === 'approve') {
        if (row.status !== 'pending' || row.expires <= now || row.nonce !== digest([role.epoch,proof,ticket])) throw Error('请重新预览，并使用本次确认码');
        set.run('approved',proof,now+10*60000,id);
        response = '已批准。应用请发 /growth apply '+id;
      } else {
        if (row.status !== 'approved') throw Error('需要先由本人批准');
        if (row.nonce !== proof || row.expires <= now) throw Error('批准已过期或依据已变化，请重新预览');
        if (db.prepare("SELECT count(*) AS n FROM proposals WHERE status='applied' AND scope=? AND base=?").get(row.scope,base).n >= 5) throw Error('该作用域已有五条，请先撤回不再适用的条目');
        set.run('applied',appliedProof,0,id);
        if (!trial) {
          const recordUse=db.prepare('INSERT OR IGNORE INTO uses VALUES(?,?,?,?,?)');
          for (const ref of refs) recordUse.run(ref,row.scene,digest(['approval',id]),'verified',now);
        }
        response = '已应用 ['+view.scope+'] '+view.text;
      }
    } else {
      if (op === 'rollback' ? row.status !== 'applied' : !['pending','approved'].includes(row.status)) throw Error('当前状态不允许该操作');
      set.run(op === 'rollback'?'reverted':'rejected','',0,id);
      if (op === 'rollback' && !trial) {
        const withdraw=db.prepare('INSERT OR IGNORE INTO uses VALUES(?,?,?,?,?)');
        for (const ref of JSON.parse(row.refs)) withdraw.run(ref,row.scene,digest(['approval',id]),'withdrawn',now);
      }
      response = op === 'rollback'?'已撤回此条成长记录。':'已拒绝此提案。';
    }
    db.prepare('INSERT INTO actions VALUES(?,?,?,?,?)').run(id,op,String(owner),String(message),now);
    checkRole();
    return response;
  });
}
