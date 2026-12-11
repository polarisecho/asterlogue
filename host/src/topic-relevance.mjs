import { tokenize } from './db.ts';

const connective = new Set(['继续', '刚才', '之前', '那边', '是什么', '什么', '哪个', '这条', '怎么', '意思', '分别', '一下', '问题', '确认', '核对', '档案', '用户', '原话', '引用', '作者', '查找', '回到', '说法', '一句', '两句', '几句']);
const lexical = text => new Set(tokenize(text).filter(word => !connective.has(word)));
const normalize = text => text.normalize('NFKC').toLowerCase();

export function topicRelevance(question, priorQuestions, terms) {
  const fingerprints = [question, ...priorQuestions].map(text => {
    const normalized = normalize(text);
    const tags = new Set(terms.filter(term => term.names.some(name => normalized.includes(name))).map(term => term.id));
    return { words: lexical(text), tags };
  });
  const fresh = fingerprints[0];
  const count = new Map();
  for (const fingerprint of fingerprints.slice(1))
    for (const word of fingerprint.words) count.set(word, (count.get(word) ?? 0) + 1);
  const weight = word => 1 + Math.log((priorQuestions.length + 1) / ((count.get(word) ?? 0) + 1));
  const sum = words => [...words].reduce((total, word) => total + weight(word), 0);
  const ranks = fingerprints.slice(1).map(({ words, tags }, index) => {
    const shared = [...fresh.words].filter(word => words.has(word));
    const lexicalScore = sum(shared) / (Math.sqrt(sum(fresh.words) * sum(words)) || 1);
    const sharedTags = [...fresh.tags].filter(id => tags.has(id)).length;
    const tagScore = sharedTags / Math.max(1, Math.min(fresh.tags.size, tags.size));
    return { index, score: Math.min(1, lexicalScore + tagScore * .24), sharedTags };
  });
  const hasAnchor = fresh.tags.size > 0 || /《[^》]+》/.test(question);
  const vague = !hasAnchor && fresh.words.size < 14 && /刚才|前面|之前|那个|这个|\b(it|that)\b/i.test(question);
  return { ranks, vague };
}

export function pickRawHistory(question, priorQuestions, terms, [switchBelow, extendAbove]) {
  const { ranks, vague } = topicRelevance(question, priorQuestions, terms);
  const last = ranks.at(-1)?.score ?? 0;
  const stable = last >= extendAbove;
  const capacity = stable ? 3 : last >= switchBelow || vague ? 2 : 1;
  const keep = new Set();
  if (ranks.length) keep.add(ranks.length - 1);
  // Returning to an older topic can restore its best matching round, including on a topic switch.
  const threshold = capacity === 1 ? Math.max(switchBelow, extendAbove * .7) : switchBelow;
  const relevant = ranks.filter(row => row.score >= threshold).sort((a, b) => b.score - a.score || b.index - a.index);
  const extra = capacity === 1 && relevant.some(row => row.index < ranks.length - 1) ? 1 : 0;
  for (const candidate of relevant) {
    if (keep.size >= capacity + extra) break;
    keep.add(candidate.index);
  }
  if (keep.size < capacity && ranks.length > 1) keep.add(ranks.length - 2);
  return { keep, last, capacity, scores: ranks.map(row => row.score), vague };
}
