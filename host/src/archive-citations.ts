import type { DatabaseSync } from 'node:sqlite';
import { getMessage, resolveIdPrefix, sessionSearchable } from './db.ts';

const sourceMarker = /\[(?:m|s|t|e|p):[a-z0-9-]{8,36}\]/gi;

export function indexProse(value: string): string {
  return value
    .replace(sourceMarker, '')
    .replace(/\[([^[\]\n]+)\]\(https?:\/\/[^)\n]+\)/gi, '$1')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|\x60)([^\r\n]+?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。；、！？,.])/g, '$1')
    .trim();
}

export function directQuotedUserSources(db: DatabaseSync, texts: string[], exclude: string[]) {
  const found = new Map<string, { id: string; content: string; at: number }>();
  const seen = new Set(exclude);
  for (const text of texts) {
    for (const match of text.matchAll(/\[(?:m|e):([a-f0-9-]{8,36})\]/gi)) {
      const id = resolveIdPrefix(db, 'm', match[1].toLowerCase());
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const row = getMessage(db, id);
      if (!row || row.kind !== 'msg' || row.role !== 'user' || !sessionSearchable(db, row.session_id)) continue;
      // Nested markers are removed from the context excerpt. The stored original is untouched.
      found.set(id, { id, at: row.at, content: row.content.replace(sourceMarker, '').slice(0, 480) });
      if (found.size === 5) return [...found.values()];
    }
  }
  return [...found.values()];
}
