const categoryTopics=new Map([
  ['纪录片','纪录片'],['人文·历史','纪录片'],['社会·美食·旅行','纪录片'],['科学·探索·自然','纪录片'],
  ['动画','动画'],['国产动画','动画'],['动画综合','动画'],['动画短片','动画'],
  ['番剧','番剧'],
  ['科普','科普视频'],['科普视频','科普视频'],['科学科普','科普视频'],
]);
const titleCategory=/^【(纪录片|动画|番剧|科普视频|科学科普|科普)】/u;
export const BILI_FEED_INTEREST_WINDOW=5;
const maxScoreGap=2.5;
const minLeaderShare=0.65;

function confirmedTopic(candidate) {
  const category=typeof candidate.category==='string' ? candidate.category.trim() : '';
  if (category) return categoryTopics.get(category);
  return categoryTopics.get(titleCategory.exec(String(candidate.t ?? '').trim())?.[1]);
}

/** At most one near-tie promotion in an already eligible, sorted generic pool. */
export function biliFeedPromotion(candidates,topics,blocked=()=>false) {
  if (candidates.length<2 || !topics.length || !Number.isFinite(candidates[0]?._score)) return null;
  const allowed=new Set(topics);
  const first=candidates[0]._score;
  for (let index=0;index<Math.min(candidates.length,BILI_FEED_INTEREST_WINDOW);index++) {
    const item=candidates[index];
    if (!Number.isFinite(item?._score) || first-item._score>maxScoreGap || item._score<first*minLeaderShare) continue;
    const topic=confirmedTopic(item);
    if (allowed.has(topic) && !blocked(item,topic)) return index ? {index,topic} : null;
  }
  return null;
}
