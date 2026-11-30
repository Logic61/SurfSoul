import fs from 'node:fs';
import crypto from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';

const show = (value) => String(value ?? '').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ');
const carriers = ['qq', 'pet', 'bili'];

function reviewPriority({ alternatives }) {
  if (alternatives.some(side => side.error)) return 0;
  if (alternatives.filter(side => side.text === '').length === 1) return 1;
  return 2;
}

function sameReply({ alternatives }) {
  // Current text-only ballots have a single text field on a successful arm.
  // If the format gains other evidence, require a separate human rating for it.
  const [left, right] = alternatives;
  return alternatives.length === 2 && alternatives.every(side =>
    side && Object.keys(side).length === 1 && typeof side.text === 'string') && left.text === right.text;
}

function sameTriad({ alternatives }) {
  const [left, right] = alternatives;
  return alternatives.length === 2 && alternatives.every(side => side && Object.keys(side).length === carriers.length) &&
    carriers.every(channel => typeof left[channel] === 'string' && left[channel] === right[channel]);
}

function rating(digits) {
  return { persona: +digits[0], context: +digits[1], interest: +digits[2], critical: digits[3] === '1' };
}

export async function reviewPending(sheet, { ask, print, save }) {
  print('每项 0–2 分，依次为人格、接话、趣味。第四位填重大失误 0/1。Q 保存退出。');
  print('优先评回放失败和沉默分歧。两臂逐字相同且均完整返回时，只填写一次分数。');
  const pending = sheet.rows.filter(row => row.preference === null);
  pending.sort((left, right) => reviewPriority(left) - reviewPriority(right));
  for (const row of pending) {
    const shared = sameReply(row);
    print('\n' + row.id + ' · ' + row.channel + '\n' + row.context.map(m => show(m.text)).join('\n') +
      '\n' + show(row.prompt) + '\n' + show(row.rubric));
    const shown = shared ? row.alternatives.slice(0, 1) : row.alternatives;
    for (const [index, side] of shown.entries()) {
      const label = shared ? 'A = B  ' : index === 0 ? 'A  ' : 'B  ';
      print(label + (side.error ? '〔回放失败〕' : show(side.text) || '〔沉默〕'));
    }
    for (;;) {
      const prompt = shared ? '相同回答的四位分数，例如 2210 > '
        : 'A 四位 B 四位 偏好，例如 2210 2120 A，平局填 = > ';
      const answer = (await ask(prompt)).trim().toUpperCase();
      if (answer === 'Q') return;
      const parsed = shared ? /^([012]{3}[01])$/.exec(answer) : /^([012]{3}[01])\s+([012]{3}[01])\s+([AB=])$/.exec(answer);
      if (!parsed) continue;
      const [, left, right = left, preference = '='] = parsed;
      row.ratings = [rating(left), rating(right)];
      row.preference = preference === '=' ? 'tie' : preference;
      save(sheet);
      break;
    }
  }
  for (const group of sheet.groups) {
    if (group.consistency.every(n => Number.isInteger(n))) continue;
    const shared = sameTriad(group);
    print('\n' + group.id + '\n' + show(group.prompt));
    const shown = shared ? group.alternatives.slice(0, 1) : group.alternatives;
    for (const [index, side] of shown.entries()) {
      print(shared ? 'A = B' : index === 0 ? 'A' : 'B');
      for (const [channel, value] of Object.entries(side))
        print(channel + '  ' + (value === null ? '〔失败〕' : show(value) || '〔沉默〕'));
    }
    for (;;) {
      const prompt = shared ? '相同三端的角色一致性，填一次 0–2 > ' : '三端像同一人的程度，各给 0–2 分，例如 2 1 > ';
      const answer = (await ask(prompt)).trim().toUpperCase();
      if (answer === 'Q') return;
      const parsed = shared ? /^([012])$/.exec(answer) : /^([012])\s+([012])$/.exec(answer);
      if (!parsed) continue;
      const [, left, right = left] = parsed;
      group.consistency = [+left, +right];
      save(sheet);
      break;
    }
  }
}

// Explicit local terminal action. The scoring and manifest commands only print aggregates.
export async function rateLocally(original, file) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('盲评须在本机交互终端打开');
  // An interrupted terminal releases the OS lock; already saved votes are resumable.
  const guard = new DatabaseSync(file + '.guard.sqlite');
  try {
    guard.exec('BEGIN IMMEDIATE');
  } catch {
    guard.close();
    throw Error('另一窗口正在填写这份盲表');
  }
  const ui = createInterface({ input: process.stdin, output: process.stdout });
  const save = (sheet) => {
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(sheet, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  };
  try {
    const sheet = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : structuredClone(original);
    if (sheet.runId !== original.runId) throw Error('评分文件属于另一批回放');
    if (!sheet.judge?.id) {
      const name = (await ui.question('本机评分人代号 > ')).trim();
      if (!name) return;
      sheet.judge = { type: 'human', id: name };
      save(sheet);
    }
    await reviewPending(sheet, { ask: (prompt) => ui.question(prompt), print: console.log, save });
  } finally {
    ui.close();
    process.stdin.pause();
    process.stdin.unref?.();
    guard.close();
  }
}
