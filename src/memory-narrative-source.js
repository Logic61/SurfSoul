import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const NARRATIVE_FILE = 'memory-card-narrative.json';

export function resolveNarrativePath(memoryDir) {
  return path.join(String(memoryDir ?? ''), NARRATIVE_FILE);
}

export function narrativeHash(value) {
  return crypto.createHash('sha1').update(String(value ?? '')).digest('hex').slice(0, 12);
}

export function safeNarrativeSlice(text, max) {
  const s = String(text ?? '');
  const limit = Math.max(0, Number(max) || 0);
  if (s.length <= limit) return s;
  const cut = s.slice(0, limit);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? cut.slice(0, -1) : cut;
}

export function narrativeDateKey(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeInputRefs(inputRefs, covered) {
  if (!Array.isArray(inputRefs) || !inputRefs.length || inputRefs.some(ref => typeof ref !== 'string' || !ref.trim())) return null;
  const refs = new Set(inputRefs);
  return covered.every(id => refs.has(id)) ? [...refs].sort() : null;
}

export function normalizeNarrativeEpisode(episode) {
  if (!episode || typeof episode.text !== 'string' || !episode.text.trim()) return null;
  const { id, date, conv, sceneKey, title, text, covers, at, generation } = episode;
  const covered = Array.isArray(covers) ? covers.map(id => String(id ?? '')).filter(Boolean) : [];
  return {
    id: String(id || `ep_${narrativeHash(`${date}|${title}|${text}`)}`),
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(date ?? '')) ? String(date) : narrativeDateKey(Date.now()),
    conv: ['私聊', '群里'].includes(String(conv ?? '')) ? String(conv) : '',
    sceneKey: String(sceneKey || ''),
    title: safeNarrativeSlice(String(title ?? '').trim(), 30),
    text: safeNarrativeSlice(text.trim(), 600),
    covers: covered,
    at: Number(at) || 0,
    ...(typeof generation === 'string' && generation ? { generation } : {}),
    ...(Object.hasOwn(episode, 'inputRefs') ? { inputRefs: normalizeInputRefs(episode.inputRefs, covered) } : {}),
  };
}

/** The identity is for one rendered version, even if the same coverage is condensed again. */
export function narrativeSourceVersion(episode) {
  return crypto.createHash('sha256').update(JSON.stringify(episode)).digest('hex');
}

export function createNarrativeSourceReader(memoryDir, fileRevision) {
  const file = resolveNarrativePath(memoryDir);
  let cache;
  return function readVersions() {
    try {
      const revision = fileRevision(file);
      if (cache?.revision === revision) return cache.versions;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
      if (!Array.isArray(raw?.episodes) || fileRevision(file) !== revision) return null;
      const episodes = raw.episodes.map(normalizeNarrativeEpisode).filter(episode => episode?.inputRefs?.length);
      const versions = new Map(episodes.map(episode => [narrativeSourceVersion(episode), episode.inputRefs]));
      cache = { revision, versions };
      return versions;
    } catch {
      return null;
    }
  };
}
