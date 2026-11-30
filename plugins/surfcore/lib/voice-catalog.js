import fs from 'node:fs';
import path from 'node:path';

const MODEL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KNOWN_MODELS = {
  furina: { label: '芙宁娜', pitch: 0, indexRate: 0.45 },
  'daniya-expanded': { label: '达妮娅 · 扩充版', pitch: 0, indexRate: 0.5 },
  'yuri-normal': { label: 'Yuri · 内录版', pitch: -1, indexRate: 0.5 },
  'elaina-ja': { label: '伊蕾娜 · 日语版', pitch: 0, indexRate: 0.5 },
};

function voiceDirectory(qq) {
  const runtime = qq?.socialV2?.voice?.tts?.rvc?.runtimeDir;
  return typeof runtime === 'string' && runtime.trim() ? path.join(runtime, 'voice') : null;
}

function regularFile(file, maxBytes = Infinity) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.size > 0 && stat.size <= maxBytes;
}

function hasModel(dir, id) {
  return regularFile(path.join(dir, `${id}.pth`)) &&
    regularFile(path.join(dir, `${id}.index`));
}

export function rvcPreviewFile(qq, id) {
  const dir = voiceDirectory(qq);
  if (!dir || typeof id !== 'string' || !MODEL_NAME.test(id) || !hasModel(dir, id)) return null;
  const sample = path.join(dir, `${id}.wav`);
  return regularFile(sample, 4 * 1024 * 1024) ? sample : null;
}

export function listRvcVoices(qq) {
  const dir = voiceDirectory(qq);
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.pth'))
    .map(entry => entry.name.slice(0, -4))
    .filter(id => MODEL_NAME.test(id) && hasModel(dir, id))
    .sort()
    .map(id => ({
      id, label: id, pitch: 0, indexRate: 0.45, ...KNOWN_MODELS[id],
      preview: Boolean(rvcPreviewFile(qq, id)),
    }));
}
