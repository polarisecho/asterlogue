export interface ArchiveFilters {
  sessionId?: string;
  counterpart?: string;
  from?: number;
  until?: number;
  offset?: number;
  targetIds?: string[];
}

export function archiveScope(query: string) {
  let conversationNumber: string | undefined;
  let counterpart: string | undefined;
  const text = query.replace(/(?:^|\s)(对话\s*id|对话|conversation(?:_number|_id)?|对方|counterpart)\s*[=＝]\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/gi,
    (_match, key: string, double: string | undefined, single: string | undefined, bare: string | undefined) => {
      const value = (double ?? single ?? bare ?? '').trim();
      if (/^(?:对方|counterpart)$/i.test(key)) counterpart = value;
      else conversationNumber = value;
      return ' ';
    }).trim();
  return { text, conversationNumber, counterpart };
}

/* 档案时间按北京时间查询。结束日期包含当天，数据库用次日零点作开区间。 */
function day(value: string, year: number): number {
  const parts = /^(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})[日号]?$/.exec(value.trim());
  if (!parts) throw new Error('日期请用 YYYY-MM-DD');
  const [, rawYear, month, date] = parts;
  const stamp = Date.UTC(Number(rawYear ?? year), Number(month) - 1, Number(date));
  const parsed = new Date(stamp);
  if (parsed.getUTCFullYear() !== Number(rawYear ?? year) || parsed.getUTCMonth() + 1 !== Number(month) || parsed.getUTCDate() !== Number(date)) {
    throw new Error('日期不存在');
  }
  return stamp - 8 * 60 * 60 * 1000;
}

export function archiveQuery(query: string, start = '', end = '', now = Date.now()): { text: string; from?: number; until?: number } {
  const year = new Date(now + 8 * 60 * 60 * 1000).getUTCFullYear();
  let text = query.trim();
  if (!start && !end) {
    const namedDay = '(?:\\d{4}[-/年])?\\d{1,2}[-/月]\\d{1,2}[日号]?';
    const dates = new RegExp(`^(${namedDay})(?:(?:\\s*(?:至|到|~|～|—|–|\\.\\.)\\s*|\\s+-\\s+)(${namedDay}|\\d{1,2}[日号]))?$`).exec(text);
    if (dates) {
      start = dates[1];
      end = dates[2] ?? start;
      if (/^\d{1,2}[日号]$/.test(end)) end = start.replace(/\d{1,2}[日号]?$/, end);
      text = '';
    }
  }
  const from = start ? day(start, year) : undefined;
  const endYear = start ? Number(/^(\d{4})[-/年]/.exec(start)?.[1] ?? year) : year;
  const until = end ? day(end, endYear) + 86_400_000 : undefined;
  if (from !== undefined && until !== undefined && from >= until) throw new Error('结束日期早于开始日期');
  return { text, from, until };
}
