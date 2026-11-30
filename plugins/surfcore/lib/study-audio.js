import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cloudSpeechStream } from './study-model.js';

// A short-lived ticket lets the bubble render immediately. Its player and replay
// button share one synthesis even if Chromium opens the media URL twice.
export function createStudyAudio({ chat, audioUrlFor, prefix, token }) {
  const tickets = new Map();
  let active = 0;
  function remember(id, text, voice, voiceId, role, canSynthesize) {
    if (tickets.size >= 32) tickets.delete(tickets.keys().next().value);
    const ticket = { text, voice, voiceId, role: role && { id: role.id, epoch: role.epoch }, canSynthesize };
    tickets.set(id, ticket);
    const expiry = setTimeout(() => tickets.delete(id), 10 * 60_000);
    expiry.unref();
  }
  function issue(text, voice, voiceId, role, canSynthesize) {
    const id = randomUUID();
    remember(id, text, voice, voiceId, role, canSynthesize);
    return { url: prefix + id + '?token=' + encodeURIComponent(token()) };
  }
  function canServe(ticket) {
    return (!ticket.role || chat.isRoleCurrent(ticket.role)) && (ticket.canSynthesize?.() ?? true);
  }
  function rejectStale(res) {
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else { res.writeHead(409, { 'Cache-Control': 'no-store' }); res.end(); }
  }
  async function synthesize(ticket, res) {
    if (ticket.voice === 'pet') {
      const deliveryBlock = ticket.canSynthesize ? () => canServe(ticket) ? '' : 'study-growth-changed' : undefined;
      const audio = await chat.synthesize(ticket.text, deliveryBlock);
      if (!audio.ok) throw new Error(audio.error);
      return { location: audioUrlFor(audio.key) };
    }
    const signal = AbortSignal.timeout(60000);
    const upstream = await cloudSpeechStream(ticket.text, signal, ticket.voiceId,
      ticket.canSynthesize ? { canSubmit: () => canServe(ticket) } : undefined);
    if (!canServe(ticket)) return null;
    const parts = [];
    let length = 0;
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });
    for await (const part of upstream.body) {
      if (!canServe(ticket)) return null;
      length += part.length;
      if (length > 4 * 1024 * 1024) throw new Error('朗读音频过长');
      parts.push(part);
      if (!res.destroyed && !res.write(part)) {
        const drained = once(res, 'drain', { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
        await drained.catch(() => { if (!res.destroyed) res.destroy(); });
      }
    }
    if (!res.destroyed) res.end();
    return { bytes: Buffer.concat(parts) };
  }
  function startSynthesis(ticket, res) {
    active += 1;
    return synthesize(ticket, res).finally(() => { active -= 1; });
  }
  async function serve(id, res) {
    const ticket = tickets.get(id);
    if (!ticket) { res.writeHead(404); res.end(); return; }
    if (!canServe(ticket)) { rejectStale(res); return; }
    try {
      ticket.ready ??= startSynthesis(ticket, res);
      const audio = await ticket.ready;
      if (!audio) ticket.ready = null;
      if (res.writableEnded || res.destroyed) return;
      if (!audio || !canServe(ticket)) { rejectStale(res); return; }
      if (audio.location) { res.writeHead(302, { Location: audio.location, 'Cache-Control': 'no-store' }); res.end(); }
      else { res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.bytes.length, 'Cache-Control': 'no-store' }); res.end(audio.bytes); }
    } catch {
      ticket.ready = null;
      if (!canServe(ticket)) rejectStale(res);
      else if (!res.headersSent) { res.writeHead(502); res.end(); }
      else res.destroy();
    }
  }
  function serveChat(id, message, res, role) {
    const key = JSON.stringify(['chat', role?.id, role?.epoch, id]);
    if (!tickets.has(key)) remember(key, message.text, 'deepseek', message.voiceId, role, message.canSynthesize);
    return serve(key, res);
  }
  return { issue, serve, serveChat, isBusy: () => active > 0 };
}
