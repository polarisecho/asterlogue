import type { DatabaseSync } from 'node:sqlite';
import type { ArchiveFilters } from './archive-query.ts';

export const SPECIAL_KINDS = ['setting', 'literary', 'event', 'emotion'] as const;
export const EMOTIONS = ['生气', '疑惑', '开心', '震撼', '难过', '焦虑', '害怕', '感动'] as const;

export interface SpecialMark {
  message_id: string;
  quote: string;
  kind: typeof SPECIAL_KINDS[number];
  emotion: typeof EMOTIONS[number] | '';
}

export function ensureSpecialMarks(d: DatabaseSync): void {
  d.exec(`CREATE TABLE IF NOT EXISTS special_marks (
    src TEXT NOT NULL, message_id TEXT NOT NULL, quote TEXT NOT NULL,
    kind TEXT NOT NULL, emotion TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (src, message_id, quote, kind, emotion));
    CREATE INDEX IF NOT EXISTS idx_special_marks_kind ON special_marks(kind, emotion);
  `);
}

export function parseSpecialMarks(raw: unknown, originals: Map<string, string>): SpecialMark[] {
  const MAX_QUOTE_UNITS = 360;

  if (!Array.isArray(raw)) {
    return [];
  }

  const isKind = (value: unknown): value is (typeof SPECIAL_KINDS)[number] =>
    typeof value === 'string' && (SPECIAL_KINDS as readonly string[]).indexOf(value) !== -1;

  const isEmotion = (value: unknown): value is (typeof EMOTIONS)[number] =>
    typeof value === 'string' && (EMOTIONS as readonly string[]).indexOf(value) !== -1;

  const seen = new Set<string>();
  const marks: SpecialMark[] = [];

  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;

    if (typeof record.message_id !== 'string') {
      continue;
    }
    const messageId = record.message_id.trim();
    if (messageId === '') {
      continue;
    }

    const source = originals.get(messageId);
    if (typeof source !== 'string') {
      continue;
    }

    if (typeof record.quote !== 'string') {
      continue;
    }
    const quote = record.quote.trim();
    if (quote === '' || quote.length > MAX_QUOTE_UNITS) {
      continue;
    }
    if (!source.includes(quote)) {
      continue;
    }

    if (!isKind(record.kind)) {
      continue;
    }
    const kind = record.kind;

    const emotion = isEmotion(record.emotion) ? record.emotion : '';
    if (kind === 'emotion' && !emotion) continue;
    const detail = kind === 'emotion' ? emotion : '';

    const dedupeKey = JSON.stringify([messageId, quote, kind, detail]);
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);

    marks.push({ message_id: messageId, quote, kind, emotion: detail });
  }

  return marks;
}

export function listSpecialMarks(d: DatabaseSync, f: ArchiveFilters & {
  query: string; kind: string; emotion: string; role: string; limit: number;
}) {
  return d.prepare(`
    SELECT DISTINCT x.message_id, x.quote, x.kind, nullif(x.emotion, '') AS emotion,
      m.role, m.at, coalesce(parent.number, s.number) AS conversation_number,
      coalesce(parent.counterpart, s.counterpart) AS counterpart
    FROM special_marks x JOIN messages m ON m.id = x.message_id
    JOIN sessions s ON s.id = m.session_id LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE coalesce(parent.searchable, s.searchable) = 1
      AND (? = '' OR x.kind = ?) AND (? = '' OR x.emotion = ?) AND (? = '' OR m.role = ?)
      AND (? = '' OR instr(lower(x.quote), lower(?)) > 0)
      AND (? IS NULL OR coalesce(parent.id, s.id) = ? OR s.id = ?)
      AND (? IS NULL OR lower(coalesce(parent.counterpart, s.counterpart)) = lower(?))
      AND (? IS NULL OR m.at >= ?) AND (? IS NULL OR m.at < ?)
    ORDER BY m.at DESC, x.message_id, x.kind, x.quote LIMIT ? OFFSET ?
  `).all(f.kind, f.kind, f.emotion, f.emotion, f.role, f.role, f.query, f.query,
    f.sessionId ?? null, f.sessionId ?? null, f.sessionId ?? null, f.counterpart ?? null, f.counterpart ?? null,
    f.from ?? null, f.from ?? null, f.until ?? null, f.until ?? null, f.limit, f.offset ?? 0);
}
