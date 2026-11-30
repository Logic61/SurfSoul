import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  findQqFactCorrection, matchQqFactCorrection, matchQqFactWithdrawal, qqFactSourceHash,
  recallQqFactCorrection, recordQqCorrectionDelivery, recordQqFactCorrection, withdrawQqFactCorrection,
} from '../src/qq-correction-store.js';
import { proposeHabit } from '../src/role-growth.js';

const NOW = Date.UTC(2026, 10, 27, 8);
const DAY = 24 * 60 * 60 * 1000;
const SUBJECT = { scene:'group:77', peer:'42' };
const DEFAULT_DELIVERY = { ...SUBJECT, replyId:'-711', triggerId:'900' };
const DEFAULT_FEEDBACK = { ...SUBJECT, replyId:'-711', feedbackId:'901', text:'不是蓝纸，是灰纸。' };

function fixture(t) {
  const scratch = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(scratch, 'surf-qq-corrections-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), scratch);
    fs.rmSync(dir, { recursive:true });
  });
  const role = { id:'fixture', dir, epoch:1 };
  const persona = path.join(dir, 'persona.md');
  fs.writeFileSync(persona, '# 角色底稿');
  const memory = path.join(dir, 'memory');
  return { role, memory, persona, file:path.join(memory, 'role-growth.sqlite') };
}

test('only one complete explicit replacement is recognized', () => {
  for (const line of ['不是蓝纸，是灰纸。', '是周五，不是周四！', '不是我说的，是老刘说的。']) {
    assert.equal(matchQqFactCorrection(line), true, line);
  }
  for (const line of ['还是说错了。', '这次接得好', '不是那个，是这个。', '不是蓝纸，是蓝纸。',
    '不是蓝纸，是[敏感记录]。', '不是蓝纸，是灰纸？', '不是蓝纸，是灰纸。\n另说一句', '不是A，是…']) {
    assert.equal(matchQqFactCorrection(line), false, line);
  }
});

test('orphan or incompatible feedback cannot create or substitute a delivery', t => {
  const { role, memory, file } = fixture(t);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW), false);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW), null);
  assert.equal(fs.existsSync(file), false);
  assert.equal(recordQqCorrectionDelivery(memory, role, { ...DEFAULT_DELIVERY, scene:'private:7' }, NOW), false);
  assert.equal(recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW), true);
  assert.equal(recordQqCorrectionDelivery(memory, role, { ...DEFAULT_DELIVERY, peer:'43' }, NOW + 1), false);
  for (const overrides of [{ replyId:'711' }, { scene:'group:78' }, { peer:'43' }, { feedbackId:'900' },
    { feedbackId:'-711' }, { sensitive:true }, { localOnly:true }, { text:'还是说错了' }]) {
    assert.equal(recordQqFactCorrection(memory, role, { ...DEFAULT_FEEDBACK, ...overrides }, NOW + 1), false);
  }
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW - 1), false);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  assert.equal(recordQqFactCorrection(memory, role, { ...DEFAULT_FEEDBACK, text:'不是蓝纸，是白纸。' }, NOW + 2), false);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW + 2).sourceHash,
    qqFactSourceHash(DEFAULT_FEEDBACK.text));
  const uncorrected = { ...DEFAULT_DELIVERY, replyId:'-712' };
  assert.equal(recordQqCorrectionDelivery(memory, role, uncorrected, NOW), true);
  assert.equal(recordQqFactCorrection(memory, role, { ...DEFAULT_FEEDBACK, replyId:'-712', feedbackId:'902' }, NOW + 2 * DAY + 1), false);

  const db = new DatabaseSync(file, { readOnly:true });
  try {
    const facts = db.prepare('SELECT * FROM qq_fact_corrections').all();
    assert.equal(facts.length, 1);
    assert.match(JSON.stringify(facts), /901/);
    assert.doesNotMatch(fs.readFileSync(file).toString('utf8'), /蓝纸|灰纸/);
  } finally { db.close(); }
});

test('exact references survive a new session but stay within person, scene, role, epoch and persona', t => {
  const { role, memory, persona } = fixture(t);
  assert.equal(recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW), true);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  const expected = { sourceId:'qq:group:77:901', sourceHash:qqFactSourceHash(DEFAULT_FEEDBACK.text),
    feedbackId:'901', replyId:'-711', at:NOW + 1 };
  assert.deepEqual(findQqFactCorrection(memory, { ...role }, { ...SUBJECT, anchorId:'-711' }, NOW + DAY), expected);
  assert.deepEqual(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + DAY), expected);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'902' }, NOW + DAY), null);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901', peer:'43' }, NOW + DAY), null);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901', scene:'private:42' }, NOW + DAY), null);
  assert.equal(findQqFactCorrection(memory, { ...role, epoch:2 }, { ...SUBJECT, anchorId:'901' }, NOW + DAY), null);
  assert.equal(findQqFactCorrection(memory, { ...role, id:'other' }, { ...SUBJECT, anchorId:'901' }, NOW + DAY), null);
  fs.writeFileSync(persona, '# 更换角色底稿');
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + DAY), null);
  assert.equal(recordQqFactCorrection(memory, role, { ...DEFAULT_FEEDBACK, feedbackId:'902' }, NOW + 2), false);
});

test('the same peer can withdraw by quoting either link and explicitly correct again after withdrawal', t=>{
  const { role, memory } = fixture(t);
  assert.equal(matchQqFactWithdrawal('撤回刚才的更正'), true);
  assert.equal(matchQqFactWithdrawal('刚才那条更正我收回。'), true);
  assert.equal(matchQqFactWithdrawal('还是说错了'), false);
  assert.equal(matchQqFactWithdrawal('撤回更正以外的信息'), false);
  const withdrawal = { ...SUBJECT, anchorId:'901', feedbackId:'902', text:'刚才那条更正我收回。' };
  assert.equal(recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW), true);
  assert.equal(withdrawQqFactCorrection(memory, role, withdrawal, NOW + 1), false);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  assert.equal(withdrawQqFactCorrection(memory, role, { ...withdrawal, peer:'43' }, NOW + 2), false);
  assert.equal(withdrawQqFactCorrection(memory, role, { ...withdrawal, scene:'group:78' }, NOW + 2), false);
  assert.equal(withdrawQqFactCorrection(memory, role, withdrawal, NOW + 3 * DAY), true);
  for (const anchorId of ['-711', '901', '902']) {
    assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId }, NOW + 3 * DAY), null);
  }
  assert.equal(recordQqFactCorrection(memory, role, { ...DEFAULT_FEEDBACK, anchorId:'902',
    feedbackId:'903', text:'不是灰纸，是白纸。' }, NOW + 3 * DAY + 1), true);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 4 * DAY).feedbackId, '903');
  assert.equal(withdrawQqFactCorrection(memory, role, { ...withdrawal, anchorId:'-711', feedbackId:'904' }, NOW + 4 * DAY), true);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'903' }, NOW + 4 * DAY + 1), null);
});

test('platform recall invalidates one stored correction without creating a second record', t=>{
  const { role, memory, file } = fixture(t);
  const notice = { scene:'private:42', peer:'42', feedbackId:'901' };
  assert.equal(recallQqFactCorrection(memory, role, notice, NOW), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(recordQqCorrectionDelivery(memory, role, {...DEFAULT_DELIVERY,scene:notice.scene}, NOW), true);
  assert.equal(recordQqFactCorrection(memory, role, {...DEFAULT_FEEDBACK,scene:notice.scene}, NOW + 1), true);
  const query = { ...notice, anchorId:DEFAULT_DELIVERY.replyId };
  assert.ok(findQqFactCorrection(memory, role, query, NOW + 2));
  assert.equal(recallQqFactCorrection(memory, role, {...notice,scene:'group:77'}, NOW + 2), false);
  assert.equal(recallQqFactCorrection(memory, role, {...notice,peer:'43'}, NOW + 2), false);
  assert.equal(recallQqFactCorrection(memory, role, notice, NOW + 2), true);
  assert.equal(recallQqFactCorrection(memory, role, notice, NOW + 3), false);
  assert.equal(findQqFactCorrection(memory, role, query, NOW + 3), null);
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    const rows = db.prepare('SELECT feedback,at,withdrawn,source_hash FROM qq_fact_corrections').all();
    assert.deepEqual(rows.map(row => ({...row})), [{feedback:'901',at:NOW+1,withdrawn:1,
      source_hash:qqFactSourceHash(DEFAULT_FEEDBACK.text)}]);
  } finally { db.close(); }
});

test('expired deliveries keep compact replay markers and stale correction rows are pruned together', t => {
  const { role, memory, file } = fixture(t);
  const first = { ...DEFAULT_DELIVERY };
  const unlinked = { ...DEFAULT_DELIVERY, replyId:'-712' };
  const fresh = { ...DEFAULT_DELIVERY, replyId:'-713' };
  assert.equal(recordQqCorrectionDelivery(memory, role, first, NOW), true);
  assert.equal(recordQqCorrectionDelivery(memory, role, unlinked, NOW), true);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  assert.equal(withdrawQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901', feedbackId:'902',
    text:'撤回刚才的更正' }, NOW + 2), true);
  assert.equal(recordQqCorrectionDelivery(memory, role, fresh, NOW + 3 * DAY), true);
  const db = new DatabaseSync(file, { readOnly:true });
  try {
    for (const prior of [first, unlinked]) {
      const row = db.prepare('SELECT base,peer,epoch,trigger FROM qq_correction_deliveries WHERE reply=?').get(prior.replyId);
      assert.deepEqual({ ...row }, { base:'', peer:'', epoch:0, trigger:'' });
      assert.equal(recordQqCorrectionDelivery(memory, role, prior, NOW + 20 * DAY), false);
    }
    assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 20 * DAY), null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM qq_fact_corrections').get().n, 2);
    assert.equal(recordQqCorrectionDelivery(memory, role, { ...fresh, replyId:'-714' }, NOW + 33 * DAY), true);
    assert.deepEqual(db.prepare('SELECT reply FROM qq_correction_deliveries ORDER BY reply').all().map(row=>row.reply),
      ['-713','-714']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM qq_fact_corrections').get().n, 0);
    assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 33 * DAY), null);
  } finally { db.close(); }
});

test('a source without the first admitted text digest stays hidden through schema migration', t => {
  const { role, memory, file } = fixture(t);
  assert.equal(recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW), true);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  const db = new DatabaseSync(file);
  try {
    db.exec('ALTER TABLE qq_fact_corrections DROP COLUMN source_hash; ALTER TABLE qq_fact_corrections DROP COLUMN withdrawn');
  } finally { db.close(); }
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW + 2), null);
  const next = { ...DEFAULT_FEEDBACK, feedbackId:'902', text:'不是灰纸，是白纸。' };
  assert.equal(recordQqFactCorrection(memory, role, next, NOW + 3), true);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW + 3).sourceHash,
    qqFactSourceHash(next.text));
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 3), null);
});

test('new correction replaces earlier correction in the same chain and same-time uncertainty withholds it', t => {
  const { role, memory } = fixture(t);
  recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW);
  recordQqCorrectionDelivery(memory, role, { ...DEFAULT_DELIVERY, replyId:'-712' }, NOW);
  assert.equal(recordQqFactCorrection(memory, role, DEFAULT_FEEDBACK, NOW + 1), true);
  const changed = { ...DEFAULT_FEEDBACK, feedbackId:'902', text:'不是灰纸，是白纸。' };
  assert.equal(recordQqFactCorrection(memory, role, changed, NOW + 2), true);
  assert.equal(recordQqFactCorrection(memory, role, { ...changed, replyId:'-712' }, NOW + 2), false);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 1).feedbackId, '901');
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 2).feedbackId, '902');
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-712' }, NOW + 2), null);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'901' }, NOW + 30 * DAY + 3), null);
  assert.equal(recordQqFactCorrection(memory, role, { ...changed, feedbackId:'903', text:'不是灰纸，是棕纸。' }, NOW + 2), true);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW + 3), null);
});

test('existing role growth databases stay readable before correction tables are created', t => {
  const { role, memory, file } = fixture(t);
  const proposal = proposeHabit(memory, role, { scene:SUBJECT.scene, text:'先让对方说完', refs:['archived-1'] }, NOW);
  const previous = fs.readFileSync(file);
  assert.equal(findQqFactCorrection(memory, role, { ...SUBJECT, anchorId:'-711' }, NOW), null);
  assert.deepEqual(fs.readFileSync(file), previous);
  assert.equal(recordQqCorrectionDelivery(memory, role, DEFAULT_DELIVERY, NOW), true);
  assert.deepEqual(proposeHabit(memory, role, { scene:SUBJECT.scene, text:'先让对方说完', refs:['archived-1'] }, NOW), proposal);
});
