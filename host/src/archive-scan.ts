import type { DatabaseSync } from 'node:sqlite';

export interface ScanTurn {
  sessionId: string;
  title: string;
  at: number;
  sourceIds: string[];
  summaryId?: string;
  status?: string;
  attempts?: number;
}

function terminal(turn: ScanTurn): boolean {
  return turn.status === 'done' || turn.status === 'none' || (turn.status === 'failed' && (turn.attempts ?? 0) >= 3);
}

export function scanTurns(db: DatabaseSync): ScanTurn[] {
  const rows = db.prepare(`SELECT m.id, m.session_id, s.title, m.role, m.at
    FROM messages m JOIN sessions s ON s.id = m.session_id
    WHERE m.source = 'chatgpt-export' AND m.kind = 'msg' AND m.status <> 'interrupted'
      AND m.role IN ('user','assistant') AND s.number IS NOT NULL
    ORDER BY s.number, m.rowid`).all() as { id: string; session_id: string; title: string; role: string; at: number }[];
  const summaries = db.prepare(`SELECT json_extract(r.source_ids, '$[0]') AS question, r.id, r.status, r.attempts
    FROM round_summaries r JOIN messages m ON m.id = json_extract(r.source_ids, '$[0]')
    WHERE m.source = 'chatgpt-export'`).all() as { question: string; id: string; status: string; attempts: number }[];
  const byQuestion = new Map(summaries.map(row => [row.question, row]));
  const turns: ScanTurn[] = [];
  let current: ScanTurn | undefined;
  for (const row of rows) {
    if (row.role === 'user') {
      const summary = byQuestion.get(row.id);
      current = { sessionId: row.session_id, title: row.title, at: row.at, sourceIds: [row.id],
        summaryId: summary?.id, status: summary?.status, attempts: summary?.attempts };
      turns.push(current);
    } else if (current?.sessionId === row.session_id) {
      current.sourceIds.push(row.id);
    }
  }
  return turns.filter(turn => turn.sourceIds.length > 1);
}

export function waitingScanTurns(db: DatabaseSync): ScanTurn[] {
  return scanTurns(db).filter(turn => !terminal(turn));
}

export function archiveScanProgress(db: DatabaseSync) {
  const grouped = new Map<string, { id: string; title: string; total: number; finished: number; empty: number; failed: number }>();
  for (const turn of scanTurns(db)) {
    const progress = grouped.get(turn.sessionId) ??
      { id: turn.sessionId, title: turn.title, total: 0, finished: 0, empty: 0, failed: 0 };
    grouped.set(turn.sessionId, progress);
    progress.total++;
    if (!terminal(turn)) continue;
    progress.finished++;
    if (turn.status === 'none') progress.empty++;
    if (turn.status === 'failed') progress.failed++;
  }
  return [...grouped.values()];
}
