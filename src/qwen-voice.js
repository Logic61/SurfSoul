import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export const QWEN_VOICE_ENDPOINT = 'https://cn-beijing.maas.qwencloudapi.com/api/v1/services/audio/tts/SpeechSynthesizer';
const QWEN_VOICE_MODEL = 'qwen-audio-3.1-tts-flash';

// System voice suffixes from the 3.1 Flash voice list. These voices already
// select the language, so the request does not also send a language hint.
const languageVoices = {
  ar: 'naseem_ar',
  es: 'albor_es',
  ms: 'bayu_ms',
  ru: 'veter_ru',
  th: 'sailom_th',
  tl: 'hiraya_tl',
  af: 'lente_af',
  az: 'ishiq_az',
  be: 'zorka_be',
  bg: 'zora_bg',
  bs: 'vedrina_bs',
  ca: 'alba_ca',
  ceb: 'bituon_ceb',
  crs: 'zetwal_crs',
  cs: 'jitrenka_cs',
  da: 'birk_da',
  el: 'avgi_el',
  'es-mx': 'brisa_es_mx',
  et: 'sade_et',
  fa: 'ava_fa',
  fi: 'aava_fi',
  he: 'or_he',
  hi: 'svar_hi',
  hr: 'lipa_hr',
  hu: 'hajnal_hu',
  hy: 'luys_hy',
  is: 'birta_is',
  ka: 'tsiskari_ka',
  kk: 'arai_kk',
  km: 'romduol_km',
  la: 'lumen_la',
  lb: 'staer_lb',
  lo: 'dao_lo',
  lt: 'ausra_lt',
  lv: 'rasa_lv',
  ml: 'nilaav_ml',
  mn: 'ayalguu_mn',
  mt: 'zerniq_mt',
  my: 'layaung_my',
  ne: 'kiran_ne',
  nl: 'linde_nl',
  nn: 'solglimt_nn',
  pl: 'zorza_pl',
  'pt-br': 'aurora_pt_br',
  ro: 'senin_ro',
  si: 'aruna_si',
  sk: 'iskra_sk',
  sl: 'zarja_sl',
  sq: 'drita_sq',
  sr: 'jasna_sr',
  sv: 'glimma_sv',
  sw: 'nuru_sw',
  ta: 'nila_ta',
  te: 'vennela_te',
  tr: 'deniz_tr',
  uk: 'zoria_uk',
  ur: 'sahar_ur',
};

export const QWEN_VOICE_LANGUAGES = [
  'zh', 'zh-yue', 'nan', 'ja', 'en', 'ko', 'fr', 'de', 'pt', 'it', 'vi', 'id',
  'zh-sh', 'zh-ne', 'zh-cq', 'zh-sx', 'zh-yn', 'zh-nb', 'zh-gs',
  ...Object.keys(languageVoices),
];

export function qwenVoiceForLanguage(language) {
  if (language === 'nan') return {model:'cosyvoice-v3-flash', voice:'longanmin_v3'};
  if (Object.hasOwn(languageVoices, language)) {
    return {model:QWEN_VOICE_MODEL, voice:`${QWEN_VOICE_MODEL}-${languageVoices[language]}`};
  }
  return {
    model:QWEN_VOICE_MODEL,
    voice:'longanhuan_v3.1',
    languageHint: language === 'zh' || language === 'en' ? undefined : language,
  };
}

const run = promisify(execFile);
let registryPending, registryUntil = 0;
export async function qwenKey() {
  const key = process.env.QWEN_API_KEY?.trim() || process.env.DASHSCOPE_API_KEY?.trim() || process.env.QWEN_API_KEI?.trim();
  if (key || process.platform !== 'win32') return key;
  // A running DSH host may have inherited its environment before the user
  // registered the variable. Read only this value, without persisting it.
  if (registryPending && Date.now() < registryUntil) return registryPending;
  registryUntil = Date.now() + 60_000;
  registryPending = (async () => { try {
    const reg = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'reg.exe');
    const {stdout} = await run(reg, ['query', 'HKCU\\Environment', '/v', 'QWEN_API_KEY'],
      {windowsHide:true, timeout:2000, maxBuffer:4096});
    return /^\s*QWEN_API_KEY\s+REG_\w+\s+(\S+)\s*$/im.exec(stdout)?.[1];
  } catch { return undefined; } })();
  return registryPending;
}

export function qwenLanguageForPetText(text) {
  return /[ぁ-ゖァ-ヺ]/u.test(text) ? 'ja' : 'zh';
}

export async function requestQwenVoice({text, language, signal, fetchImpl, voice: requestedVoice}) {
  const key = await qwenKey();
  if (!key) throw new Error('缺少 QWEN_API_KEY');
  const {model, voice, languageHint} = qwenVoiceForLanguage(language);
  const input = {text, voice:requestedVoice || voice, format:'wav', sample_rate:24000};
  if (languageHint) input.language_hints = [languageHint];
  const response = await fetchImpl(QWEN_VOICE_ENDPOINT, {
    method:'POST', headers:{'content-type':'application/json', authorization:`Bearer ${key}`},
    body:JSON.stringify({model,input}), signal, redirect:'error',
  });
  if (!response.ok) throw new Error(`Qwen 语音接口返回 HTTP ${response.status}`);
  const payload = await response.json();
  const audio = new URL(payload?.output?.audio?.url);
  const allowed = ['.aliyuncs.com', '.alibabacloud.com', '.qwencloudapi.com'];
  if (!['http:', 'https:'].includes(audio.protocol) || audio.username || audio.password || audio.port ||
      !allowed.some(suffix => audio.hostname.endsWith(suffix))) throw new Error('Qwen 返回了意外的音频地址');
  audio.protocol = 'https:';
  const file = await fetchImpl(audio.href, {signal,redirect:'error'});
  if (!file.ok) throw new Error(`Qwen 音频下载返回 HTTP ${file.status}`);
  return file;
}
