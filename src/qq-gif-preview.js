import sharp from 'sharp';

const MAX_DECODED_PIXELS = 128_000_000;
const TILE_SIZE = 384;
const GUTTER = 8;
const WHITE = '#ffffff';

function sampleFrames(delays, usablePages) {
  const usableDuration = delays.slice(0, usablePages).reduce((sum,delay) => sum + delay, 0);
  const targets = [0, usableDuration / 3, usableDuration * 2 / 3, usableDuration - 1];
  const samples = [];
  let start = 0;
  for (let page = 0; page < usablePages; page++) {
    const end = start + delays[page];
    if (targets.some(time => time >= start && time < end)) samples.push({page, start});
    start = end;
  }
  return samples;
}

// The DSH attachment pipeline normalizes each image to one frame. Compose the
// sample into one JPEG before handing it off, retaining one attachment per GIF.
export async function prepareQqVisionImage(image, maxPixels = 64_000_000) {
  if (image?.mimeType !== 'image/gif') return image;
  const addText = text => [image.text, text].filter(Boolean).join(' ');
  try {
    const limitInputPixels = Math.min(64_000_000, maxPixels);
    const {width, height, pages = 1, delay} = await sharp(image.buffer, {limitInputPixels}).metadata();
    const usablePages = Math.min(pages, Math.floor(MAX_DECODED_PIXELS / (width * height)));
    if (!usablePages || !Number.isFinite(usablePages)) throw Error('invalid GIF size');
    const delays = Array.from({length:pages}, (_,page) => delay?.[page] > 0 ? delay[page] : 100);
    const samples = sampleFrames(delays, usablePages);
    const cols = Math.min(samples.length, 2);
    const rows = Math.ceil(samples.length / cols);
    const tile = Math.min(TILE_SIZE, Math.max(width, height), Math.floor(Math.sqrt(maxPixels / (cols * rows))) - GUTTER);
    const composite = [];
    for (const {page} of samples) {
      const input = await sharp(image.buffer, {page, pages:1, limitInputPixels})
        .timeout({seconds:4})
        .resize(tile, tile, {fit:'contain', background:WHITE})
        .flatten({background:WHITE}).jpeg({quality:92}).toBuffer();
      const index = composite.length;
      composite.push({input, left:(index % cols) * (tile + GUTTER), top:Math.floor(index / cols) * (tile + GUTTER)});
    }
    const buffer = composite.length === 1 ? composite[0].input : await sharp({create:{
      width:cols * tile + (cols - 1) * GUTTER, height:rows * tile + (rows - 1) * GUTTER,
      channels:3, background:WHITE,
    }}).composite(composite).jpeg({quality:86}).toBuffer();
    const times = samples.map(({start}) => (start / 1000).toFixed(2)).join('、');
    const note = pages > 1 ? `GIF 动图，画面按从左到右、从上到下排列。抽帧时刻 ${times} 秒${usablePages < pages ? '（仅取前段）' : ''}。` : '';
    return {buffer, mimeType:'image/jpeg', text:addText(note)};
  } catch {
    return {text:addText('GIF 动图预览生成失败')};
  }
}
