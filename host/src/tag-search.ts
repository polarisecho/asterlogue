/* 标签词表检索层：对个人短词表的 名称+别名+简介(usage) 做 BM25。
   与 searchTopics 同套分词和打分参数（tokenize 复用 db.ts），逻辑独立成模块，不改 db.ts。
   用途：简介里的内容（如「时间海-xxx」标记、苍穹之下长简介）可被关键词定位到词条。 */
import type { DatabaseSync } from 'node:sqlite';
import { listPersonalTerms, tokenize } from './db.ts';

export interface TermHit {
  id: string; name: string; aliases: string[]; usage: string; score: number;
  factCount: number; topics: string[];
}

export function searchTerms(d: DatabaseSync, query: string, opts: { limit?: number; offset?: number } = {}): TermHit[] {
  const qt = tokenize(query);
  if (!qt.length) return [];
  const limit = Math.max(1, opts.limit ?? 6);
  const offset = Math.max(0, opts.offset ?? 0);
  const terms = listPersonalTerms(d);
  if (!terms.length) return [];
  const texts = terms.map(t => `${t.name} ${t.aliases.join(' ')} ${t.usage}`);
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const dfs = new Map<string, number>();
  let total = 0;
  for (const t of texts) {
    const toks = tokenize(t);
    const m = new Map<string, number>();
    for (const x of toks) m.set(x, (m.get(x) ?? 0) + 1);
    const seen = new Set<string>();
    for (const x of toks) if (!seen.has(x)) { seen.add(x); dfs.set(x, (dfs.get(x) ?? 0) + 1); }
    tfs.push(m); lens.push(toks.length); total += toks.length;
  }
  const avg = total / terms.length || 1;
  const scored: TermHit[] = [];
  terms.forEach((t, i) => {
    let s = 0;
    for (const q of new Set(qt)) {
      const df = dfs.get(q) ?? 0;
      if (!df) continue;
      const tf = tfs[i].get(q) ?? 0;
      if (!tf) continue;
      s += ((1.5 + 1) * tf) / (tf + 1.5 * (0.25 + 0.75 * lens[i] / avg)) * (Math.log(1 + (terms.length - df + 0.5) / (df + 0.5)));
    }
    if (s > 0) scored.push({ id: t.id, name: t.name, aliases: t.aliases, usage: t.usage, score: s, factCount: 0, topics: [] });
  });
  scored.sort((a, b) => b.score - a.score);
  const page = scored.slice(offset, offset + limit);
  if (page.length) {
    const ids = page.map(h => h.id);
    const ph = ids.map(() => '?').join(', ');
    const factRows = d.prepare(`SELECT term, count(*) AS n FROM tag_facts WHERE term IN (${ph}) GROUP BY term`)
      .all(...ids) as { term: string; n: number }[];
    const factCount = new Map(factRows.map(r => [r.term, r.n]));
    const topicRows = d.prepare(`SELECT DISTINCT tl.label_id, t.name FROM topic_labels tl JOIN topics t ON t.id = tl.topic_id
      WHERE tl.label_kind = 'personal' AND tl.label_id IN (${ph})`)
      .all(...ids) as { label_id: string; name: string }[];
    const topics = new Map<string, string[]>();
    for (const r of topicRows) {
      const arr = topics.get(r.label_id) ?? [];
      if (arr.length < 5) arr.push(r.name);
      topics.set(r.label_id, arr);
    }
    for (const h of page) { h.factCount = factCount.get(h.id) ?? 0; h.topics = topics.get(h.id) ?? []; }
  }
  return page;
}