// 只给整理模型补充日期依据，不替换原文中的相对时间或逐字引文。
export const archiveTimeRule = '摘要、主题概况、标签简介和联系说明默认不写日期。概念定义、功能、偏好等长期信息直接概括，不给每段加发言日期。只有原话明确提到有意义的时间，或省略时间会混淆先后、状态变化、计划或期限时才标注。同一段叙述中同一天只标一次。以各条原话的 spoken_at（北京时间）换算今天、昨天、明天等，禁止按整理时间推算。换算出的日期直接写完整 YYYY-MM-DD，尤其跨年时不得省略年份，不再附带相对词。relative_dates 仅为字面命中候选，先按上下文判断每处是否相对发言日。同句中也分别判断，例如“后天讨论先天和后天”只换算第一个“后天”。表示当今、习惯、时长、作品名或相对于其他事件的时间不按发言日换算。引用旧话用旧话自己的时间。对“这两天”“最近”等仅在时间重要时注明参照日期，保留模糊范围，不推定起止日。时间缺失或指代不清时保留不确定性。区分计划和已发生的事实。逐字引文、作品名和标签名保持原样。';

const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
});
const offsets = { 前天: -2, 昨天: -1, 今天: 0, 明天: 1, 后天: 2 };

export function sourceTime(at: number | null, text: string) {
  if (!at || !Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return { spoken_at: null };
  const spoken_at = clock.format(at);
  const dates = Object.entries(offsets).filter(([term]) => text.includes(term))
    .map(([term, delta]) => [term, clock.format(at + delta * 86400000).slice(0, 10)]);
  return dates.length ? { spoken_at, relative_dates: Object.fromEntries(dates) } : { spoken_at };
}
