import type { DatabaseSync } from 'node:sqlite';

export const RELATION_ACTS = ['state', 'ask', 'suggest', 'support', 'reject', 'event', 'plan', 'hypothesis'] as const;
export const RELATION_FORMS = ['monologue', 'artistic_reply'] as const;

type Act = typeof RELATION_ACTS[number];
type Form = typeof RELATION_FORMS[number];
type QuoteSource = { role: string; content: string };

export interface PassageRelation {
  message_id: string;
  quote: string;
  act: Act;
  form: Form | '';
  target_message_id: string;
  target_quote: string;
}

export function ensureRelationTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS topic_relations (
    topic_id TEXT NOT NULL, src TEXT NOT NULL, message_id TEXT NOT NULL, quote TEXT NOT NULL,
    act TEXT NOT NULL, form TEXT NOT NULL DEFAULT '', target_message_id TEXT NOT NULL DEFAULT '',
    target_quote TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (topic_id, src, message_id, quote, act, target_message_id, target_quote)
  );
  CREATE INDEX IF NOT EXISTS idx_topic_relations_src ON topic_relations(src);
  CREATE INDEX IF NOT EXISTS idx_topic_relations_target ON topic_relations(topic_id, target_message_id, target_quote);`);
}

export function parseRelations(input: unknown, sources: ReadonlyMap<string, QuoteSource>): PassageRelation[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const { message_id, quote, act, form, target_message_id, target_quote } = value as Partial<PassageRelation>;
    const from = typeof message_id === 'string' ? sources.get(message_id) : undefined;
    const excerpt = typeof quote === 'string' ? quote.trim() : '';
    if (!from || typeof message_id !== 'string' || !act || !RELATION_ACTS.includes(act) ||
        !excerpt || excerpt.length > 240 || !from.content.includes(excerpt)) return [];
    if (from.role !== 'user' && ['event', 'plan', 'hypothesis'].includes(act)) return [];

    const target = typeof target_message_id === 'string' ? sources.get(target_message_id) : undefined;
    const targetExcerpt = typeof target_quote === 'string' ? target_quote.trim() : '';
    const linked = (act === 'support' || act === 'reject') && from.role === 'user' &&
      target_message_id !== message_id && !!target && targetExcerpt && targetExcerpt.length <= 240 && target.content.includes(targetExcerpt);
    if ((act === 'support' || act === 'reject') && !linked) return [];
    return [{
      message_id, quote: excerpt, act,
      form: from.role === 'assistant' && form && RELATION_FORMS.includes(form) ? form : '',
      target_message_id: linked ? target_message_id! : '',
      target_quote: linked ? targetExcerpt : '',
    }];
  });
}

export function recentRelationPassages(db: DatabaseSync, sessionId: string, previousUserIds: string[]) {
  if (!previousUserIds.length) return [];
  return db.prepare(`SELECT DISTINCT rel.message_id, rel.quote, rel.act, rel.form, m.at
    FROM topic_relations rel JOIN round_summaries s ON s.id = rel.src
    JOIN messages m ON m.id = rel.message_id
    WHERE s.session_id = ? AND m.role = 'assistant'
      AND (rel.act = 'suggest' OR rel.form <> '')
      AND json_extract(s.source_ids, '$[0]') IN (SELECT value FROM json_each(?))
    ORDER BY m.at DESC LIMIT 12`).all(sessionId, JSON.stringify(previousUserIds)) as
    { message_id: string; quote: string; act: Act; form: Form | ''; at: number }[];
}

export function listRelations(db: DatabaseSync, filters: {
  topic: string; labelId: string; query: string; role: string; act: string; form: string; limit: number;
}) {
  const { topic, labelId, query, role, act, form, limit } = filters;
  return db.prepare(`
    SELECT r.message_id, r.quote, r.act, nullif(r.form, '') AS form, m.role, m.at,
      t.id AS topic_id, t.name AS topic,
      nullif(r.target_message_id, '') AS target_message_id, nullif(r.target_quote, '') AS target_quote,
      (SELECT json_object('message_id', response.message_id, 'act', response.act, 'quote', response.quote)
        FROM topic_relations response JOIN messages u ON u.id = response.message_id
        WHERE response.topic_id = r.topic_id AND u.session_id = m.session_id AND u.role = 'user'
          AND response.target_message_id = r.message_id AND response.target_quote = r.quote
          AND response.act IN ('support', 'reject') AND (u.at, u.rowid) > (m.at, m.rowid)
        ORDER BY u.at DESC, u.rowid DESC LIMIT 1) AS response
    FROM topic_relations r JOIN topics t ON t.id = r.topic_id
    JOIN messages m ON m.id = r.message_id JOIN sessions s ON s.id = m.session_id
    LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE coalesce(parent.searchable, s.searchable) = 1
      AND (? = '' OR t.id = ? OR t.name = ?)
      AND (? = '' OR EXISTS (
        SELECT 1 FROM topic_labels l WHERE l.topic_id = t.id AND l.label_kind = 'personal' AND l.label_id = ?
      ))
      AND (? = '' OR m.role = ?) AND (? = '' OR r.act = ?) AND (? = '' OR r.form = ?)
      AND (? = '' OR instr(lower(r.quote), lower(?)) > 0 OR instr(lower(t.name), lower(?)) > 0)
    GROUP BY t.id, r.message_id, r.quote, r.act, r.form, r.target_message_id, r.target_quote
    ORDER BY m.at DESC, m.rowid DESC LIMIT ?
  `).all(topic, topic, topic, labelId, labelId, role, role, act, act, form, form, query, query, query, limit) as
    (PassageRelation & { role: string; at: number; topic_id: string; topic: string; response: string | null })[];
}
