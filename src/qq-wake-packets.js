// Wake packets are physical LF-delimited JSON. A Unicode separator inside an
// incoming chat string cannot start a new bridge block.
const packetLine = /(^|\n)(【本次消息快照】|【近聊窗口（背景）】)(\r?\n)([^\r\n]+)/gu;
const historyLine = /(^|\n)(【近聊摘录（旧消息，不必再回；引用或图片可按原消息回查）】)(\r?\n)([^\r\n]+)/gu;
const own = (object,key) => Object.hasOwn(object,key);
export const qqWithdrawalStop = 'QQ 来信在模型提交前撤回。下一轮按当前对话取材。';

export function isQqWithdrawnModelRequest(reason) {
  return reason?.kind==='error' && reason.error?.message===qqWithdrawalStop;
}

function* wakePackets(text, pattern = packetLine) {
  for (const match of text.matchAll(pattern)) {
    const [,prefix,label,separator,raw] = match;
    let packet;
    try { packet=JSON.parse(raw); } catch { continue; }
    const rows = label === '【本次消息快照】'
      ? Array.isArray(packet?.messages) && Array.isArray(packet.recent) && [...packet.messages,...packet.recent]
      : Array.isArray(packet) && packet;
    if (!rows) continue;
    const start = match.index+prefix.length+label.length+separator.length;
    yield {start,end:start+raw.length,packet,rows};
  }
}

export function qqGroupMemberIds(rows) {
  const members = new Set();
  for (const row of rows) {
    const id = String(row?.userId ?? '');
    if (!row?.isSelf && /^\d{1,20}$/u.test(id) &&
        (typeof row.userId === 'string' || Number.isSafeInteger(row.userId))) members.add(id);
  }
  return members;
}

export function qqGroupMemberIdsInWake(text) {
  return qqGroupMemberIds([...wakePackets(text)].flatMap(packet=>packet.rows));
}

export function qqWakeRowsMatch(text, predicate) {
  for (const {rows} of wakePackets(text)) {
    if (rows.some(predicate)) return true;
  }
  return false;
}

export function mapQqWakeRows(text, project, {history=false}={}) {
  const parts = [];
  let cursor = 0;
  for (const {start,end,packet} of wakePackets(text,history ? historyLine : packetLine)) {
    let changed = false;
    const map = rows => rows.map(row => {
      const view = project(row);
      if (view !== row) changed = true;
      return view;
    });
    const next = Array.isArray(packet) ? map(packet) : {...packet,messages:map(packet.messages),recent:map(packet.recent)};
    if (!changed) continue;
    parts.push(text.slice(cursor,start),JSON.stringify(next));
    cursor = end;
  }
  return parts.length ? parts.join('') + text.slice(cursor) : text;
}

export function stripQqWakePacketAddresses(text) {
  const parts = [];
  let cursor = 0;
  for (const {start,end,packet,rows} of wakePackets(text)) {
    let changed = false;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || (!own(row,'addressAs') && !own(row,'nicknameNote'))) continue;
      delete row.addressAs;
      delete row.nicknameNote;
      changed = true;
    }
    if (changed) {
      parts.push(text.slice(cursor,start),JSON.stringify(packet));
      cursor = end;
    }
  }
  return parts.length ? parts.join('')+text.slice(cursor) : text;
}
