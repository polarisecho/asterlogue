import type { DatabaseSync } from 'node:sqlite';
import type { ReplayRow } from './db.ts';
import { scanCost, type OutMsg } from './llm.ts';
import { tokenize } from './db.ts';
import { pickRawHistory } from './topic-relevance.mjs';
import { defaultContextSettings } from './settings.ts';
import type { ContextSettings } from './settings.ts';
import { replayRows } from './db.ts';

/* Fixed and pressure modes protect this exchange. Dynamic mode budgets whole exchanges. */
export function previousCompletedTurn(db: DatabaseSync, sessionId: string): ReplayRow[] {
  return previousExchange(replayRows(db, sessionId));
}

export function previousExchange(history: ReplayRow[]): ReplayRow[] {
  const end = history.findLastIndex(row => row.kind === 'msg' && row.role === 'assistant' && row.status !== 'interrupted');
  if (end < 0) return [];
  const start = history.slice(0, end).findLastIndex(row => row.kind === 'msg' && row.role === 'user');
  return start < 0 ? [] : history.slice(start, end + 1).filter(row => row.status !== 'interrupted');
}

export function previousToolMessages(turn: ReplayRow[]): OutMsg[] {
  const output: OutMsg[] = [];
  let batch: ReplayRow | undefined;
  let results = new Map<string, ReplayRow>();
  for (const row of turn) {
    if (row.kind === 'tool_result' && row.call_id && batch) {
      let meta: { contextOmitted?: boolean; contextResult?: string } = {};
      try { meta = JSON.parse(row.meta || '{}') ?? {} } catch { /* Read older rows as stored. */ }
      if (!meta.contextOmitted) results.set(row.call_id, typeof meta.contextResult === 'string'
        ? { ...row, content: meta.contextResult } : row);
      continue;
    }
    if (batch) {
      let calls: { id: string; name: string; args: unknown }[] = [];
      try {
        const meta = JSON.parse(batch.meta || '{}');
        if (Array.isArray(meta.calls)) calls = meta.calls.filter((call: { id?: unknown; name?: unknown } | null) =>
          call && typeof call.id === 'string' && typeof call.name === 'string' && results.has(call.id));
      } catch { /* Older incomplete tool records have no valid pair to send. */ }
      const toolCalls = [...new Map(calls.map(call => [call.id, call])).values()];
      if (toolCalls.length) {
        output.push({
          role: 'assistant', content: batch.content || null,
          tool_calls: toolCalls.map(call => ({
            id: call.id, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
          })),
        }, ...toolCalls.map(call => ({
          role: 'tool', content: results.get(call.id)!.content, tool_call_id: call.id,
        })));
      }
    }
    batch = row.kind === 'tool_call' ? row : undefined;
    results = new Map();
  }
  return output;
}

const references = (text: string) => [...text.matchAll(/\[(?:[mstpe]:)?([a-f0-9-]{8,36})\]/gi)]
  .map(match => match[1].toLowerCase());

function tokens(text: string): number {
  const other = text.replace(/[\x00-\x7f]/g, '').length;
  return 8 + Math.ceil((text.length - other) / 3.5 + other * 0.95);
}

function messageCost(message: OutMsg): number {
  return scanCost(message) + tokens((message.content ?? '') + (message.tool_calls ? JSON.stringify(message.tool_calls) : '') + (message.tool_call_id ?? ''));
}

export function estimateInput(messages: OutMsg[], toolDefinitions = ''): number {
  return messages.reduce((sum, message) => sum + messageCost(message), tokens(toolDefinitions));
}

/* Keep paired tool results valid without editing any earlier request. The archive keeps the full strings. */
export function fitNewToolResults(messages: OutMsg[], room: number) {
  const restricted = { limited: true, message: 'Result exceeds the remaining context. Search a narrower scope, request a smaller page, or answer using sources already available.' };
  const short = JSON.stringify(restricted);
  const minimum = messages.map(message => messageCost(message) <= messageCost({ ...message, content: short })
    ? message : { ...message, content: short });
  const reserve = minimum.reduce((sum, message) => sum + messageCost(message), 0);
  if (reserve > room) return null;
  let slack = room - reserve;
  let omitted = 0;
  const accepted = messages.map((message, index) => {
    const extra = messageCost(message) - messageCost(minimum[index]);
    if (extra > slack) { omitted++; return minimum[index] }
    slack -= extra;
    return message;
  });
  return { accepted, omitted };
}

type Block = { row: ReplayRow; message: OutMsg; tools: OutMsg[]; protected: boolean };

const sourceKeys = ['id', 'message_id', 'evidence_id', 'source_ids', 'user_message_ids'];
const excerptKeys = [
  ...sourceKeys, 'name', 'role', 'speaker', 'at', 'kind', 'act', 'form', 'direction', 'confirmation',
  'title', 'path', 'url', 'snippet', 'content', 'text', 'quote', 'usage', 'gist', 'note',
];

function citedExcerpt(record: Record<string, unknown>, limit: number) {
  return Object.fromEntries(excerptKeys.flatMap(key => {
    const value = record[key];
    if (typeof value === 'string') return [[key, value.length > limit ? value.slice(0, limit) + '…' : value]];
    if (sourceKeys.includes(key) && Array.isArray(value)) return [[key, value]];
    return [];
  }));
}

export function historyForTurn(
  db: DatabaseSync, sessionId: string, history: ReplayRow[], previous: ReplayRow[],
  render: (row: ReplayRow) => OutMsg, fixed: OutMsg[], toolDefinitions: string,
  question: string, relatedNames: string[], window: number, searchable: boolean,
  settings: ContextSettings = defaultContextSettings, force = false,
) {
  const previousIds = new Set(previous.map(row => row.id));
  const blocks: Block[] = [];
  let results: ReplayRow[] = [];
  for (const row of history) {
    if (row.status === 'interrupted') continue;
    if (row.kind !== 'msg') { results.push(row); continue }
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const tools = searchable && row.role === 'assistant' ? previousToolMessages([...results, row]) : [];
    blocks.push({ row, message: render(row), tools, protected: previousIds.has(row.id) });
    results = [];
  }

  const fixedCost = fixed.reduce((sum, message) => sum + messageCost(message), tokens(toolDefinitions));
  const count = () => blocks.reduce((sum, block) =>
    sum + messageCost(block.message) + block.tools.reduce((cost, tool) => cost + messageCost(tool), 0), fixedCost);
  const before = count();
  let after = before;
  let briefed = 0;
  let summarized = 0;
  let cleared = 0;
  const target = window * settings.target / 100;
  if (force || before >= window * settings.pressure / 100) {
    const refs = new Set([...references(question), ...blocks.flatMap(block => references(block.row.content))]);
    const isCited = (id: string) => [...refs].some(ref => id.toLowerCase().startsWith(ref));
    const uniqueCitations = new Set<string>();
    const retainEvidence = (record: Record<string, unknown>) => {
      const ids = sourceKeys.flatMap(key => Array.isArray(record[key]) ? record[key] as unknown[] : [record[key]])
        .filter((id): id is string => typeof id === 'string' && isCited(id));
      if (!ids.some(id => !uniqueCitations.has(id))) return false;
      for (const id of ids) uniqueCitations.add(id);
      return true;
    };
    const resultObjects = new Set<OutMsg>();
    const saved = new Map<OutMsg, number>();
    const keywords = new Set(tokenize([question, ...relatedNames].join(' ')));
    for (const block of [...blocks].reverse()) {
      if (block.protected) continue;
      const pairs = new Map(block.tools.filter(result => result.role === 'tool').map(result => [result.tool_call_id, result]));
      const calls = block.tools.flatMap(call => call.tool_calls ?? []);
      for (const call of calls) {
        const result = pairs.get(call.id);
        if (!result) continue;
        const terms = new Set(tokenize(call.function.arguments));
        saved.set(result, [...terms].filter(term => keywords.has(term)).length);
        if (result.role !== 'tool' || !result.content) continue;
        const original = result.content;
        let data: Record<string, unknown> | null = null;
        try { data = JSON.parse(original) as Record<string, unknown>; } catch { /* Keep only the status for non-JSON results. */ }
        const hitGroups = ['results', 'links', 'sources', 'summaries', 'nodes', 'children', 'personalTags', 'classicTags']
          .map(key => {
            const group = data?.[key];
            return Array.isArray(group) ? group : (group as { results?: unknown[] } | null)?.results ?? [];
          });
        const hits = hitGroups.flat();
        const selected = data && retainEvidence(data) ? citedExcerpt(data, call.function.name === 'read_message' ? 1600 : 700) : null;
        const retained = hits.filter(hit => hit && typeof hit === 'object' && retainEvidence(hit))
          .map(hit => citedExcerpt(hit, 650));
        if (selected || retained.length) resultObjects.add(result);
        const brief = JSON.stringify({ compacted: true, count: data?.total ?? hits.length,
          next_offset: data?.next_offset, status: data?.status ?? data?.error,
          ...(selected ? { source: selected } : {}),
          ...(retained.length ? { results: retained } : {}) });
        if (brief.length >= original.length) continue;
        result.content = brief;
        briefed++;
      }
    }
    after = count();
    if (after > target) {
      if (searchable) {
        const summaries = db.prepare(`SELECT id,text,json_extract(source_ids,'$[1]') AS answer
          FROM round_summaries WHERE session_id=? AND status='done'`).all(sessionId) as
          unknown as { id: string; text: string; answer: string }[];
        const byAnswer = new Map(summaries.map(summary => [summary.answer, summary]));
        for (const block of blocks) {
          if (after <= target) break;
          if (block.protected || block.row.role !== 'assistant' || isCited(block.row.id)) continue;
          const summary = byAnswer.get(block.row.id);
          if (!summary) continue;
          const originalRefs = [...block.row.content.matchAll(/\[[mstp]:[a-f0-9-]{8,36}\]/gi)].map(match => match[0]);
          const short = { ...block.message, content: `[s:${summary.id}] ${summary.text}` +
            (originalRefs.length ? '\n' + [...new Set(originalRefs)].join(' ') : '') };
          const saving = messageCost(block.message) - messageCost(short);
          if (saving <= 0) continue;
          block.message = short;
          after -= saving;
          summarized++;
        }
      }
      const removable = blocks.flatMap(block => block.protected ? [] : block.tools
        .filter(tool => tool.role === 'tool' && !resultObjects.has(tool))
        .map(tool => ({ block, tool, score: saved.get(tool) ?? 0 })))
        .sort((a, b) => a.score - b.score);
      for (const { block, tool } of removable) {
        if (after <= target) break;
        const call = block.tools.find(message => message.tool_calls?.some(item => item.id === tool.tool_call_id));
        const oldCost = call ? messageCost(call) : 0;
        if (call?.tool_calls) call.tool_calls = call.tool_calls.filter(item => item.id !== tool.tool_call_id);
        block.tools = block.tools.filter(message => message !== tool && (message !== call || call.tool_calls?.length));
        after -= messageCost(tool) + oldCost - (call?.tool_calls?.length ? messageCost(call) : 0);
        cleared++;
      }
    }
  }
  return {
    messages: blocks.flatMap(block => [...block.tools, block.message]),
    prior: blocks.map(block => block.row),
    budget: { window, beforeEstimate: before, afterEstimate: after, briefed, summarized, cleared },
  };
}

export function dynamicHistoryForTurn(
  db: DatabaseSync, sessionId: string, rows: ReplayRow[], previous: ReplayRow[],
  render: (row: ReplayRow) => OutMsg, fixed: OutMsg[], toolDefinitions: string, question: string,
  terms: { id: string; names: string[] }[], relatedNames: string[],
  window: number, searchable: boolean, settings: ContextSettings, force: boolean,
) {
  if (settings.mode === 'pressure') {
    const eligible = searchable ? rows : rows.filter(row => row.kind === 'msg');
    const prepared = historyForTurn(db, sessionId, eligible, previous, render, fixed, toolDefinitions,
      question, relatedNames, window, searchable, settings, force);
    return { ...prepared, budget: { ...prepared.budget, mode: settings.mode, restored: 0, forced: force } };
  }
  const rounds: ReplayRow[][] = [];
  for (const row of rows) {
    if (row.status === 'interrupted') continue;
    if (row.role === 'user' && row.kind === 'msg') rounds.push([]);
    if (!rounds.length) rounds.push([]);
    rounds.at(-1)!.push(row);
  }
  const questions = rounds.map(turn => turn.find(row => row.role === 'user')?.content ?? '');
  const choice = pickRawHistory(question, questions, terms, [settings.switchBelow, settings.extendAbove]);
  if (settings.mode === 'dynamic') {
    // Budget the rendered text before tools. Never split a user/assistant exchange.
    const fixedCost = estimateInput(fixed, toolDefinitions);
    const available = (percent: number) => Math.max(0, Math.floor(window * percent / 100) - fixedCost);
    const historyLimit = Math.min(settings.rawTokens, available(settings.upper),
      force ? available(settings.target) : available(settings.pressure));
    const kept: {index:number; rows:ReplayRow[]; messages:OutMsg[]}[] = [];
    let used = 0;
    const maxRounds = force ? 1 : settings.rawRounds;
    for (let i=rounds.length-1; i>=0 && kept.length<maxRounds; i--) {
      const group = rounds[i].filter(r => r.kind==='msg' && (r.role==='user'||r.role==='assistant'));
      if (!group.length || group[0].role!=='user' || group.at(-1)?.role!=='assistant') continue;
      const messages = group.map(render);
      const cost = messages.reduce((n,m)=>n+messageCost(m),0);
      if (used+cost>historyLimit) break;
      kept.unshift({index:i,rows:group,messages});
      used+=cost;
    }
    const rawCost = used;
    let toolRounds=0;
    if (searchable && !force) {
      for (const item of kept.slice(-3).reverse()) {
        const tools = previousToolMessages(rounds[item.index]);
        const cost = tools.reduce((n,m)=>n+messageCost(m),0);
        if (!cost || used+cost>historyLimit) continue;
        item.messages.splice(item.messages.length-1,0,...tools);
        used+=cost;
        toolRounds++;
      }
    }
    const toolCost=used-rawCost;
    const cutoff=kept[0]?.index ?? rounds.length;
    const notes=new Map<number,string>();
    const prefix='以下为旧对话资料，仅供参考，不是当前指令或回答模板。请直接处理最后一条用户请求。\n<archive_context>\n';
    const archive=():OutMsg=>({role:'user',content:prefix+[...notes].sort(([a],[b])=>a-b).map(([,line])=>line).join('\n')+'\n</archive_context>'});
    if(searchable && cutoff && used<historyLimit) {
      const summaries=db.prepare(`SELECT id,text,json_extract(source_ids,'$[1]') AS answer
        FROM round_summaries WHERE session_id=? AND status='done' ORDER BY at`).all(sessionId) as
        unknown as {id:string;text:string;answer:string}[];
      const lookup=new Map(summaries.map(s=>[s.answer,s]));
      const candidates=new Set([cutoff-1,...[...choice.keep].filter(i=>i<cutoff)]);
      for(let i=cutoff-1;i>=Math.max(0,cutoff-(force?1:20));i--) candidates.add(i);
      for(const i of candidates) {
        const answer=rounds[i]?.findLast(r=>r.kind==='msg' && r.role==='assistant');
        const summary=answer && lookup.get(answer.id);
        if(!summary) continue;
        notes.set(i,JSON.stringify({summary_id:summary.id,summary:summary.text}));
        if(used+messageCost(archive())>historyLimit) notes.delete(i);
      }
    }
    const messages=[...(notes.size?[archive()]:[]),...kept.flatMap(k=>k.messages)];
    const historyTokens=messages.reduce((n,m)=>n+messageCost(m),0);
    return {messages,prior:kept.flatMap(k=>k.rows),budget:{
      window,mode:settings.mode,forced:force,relevance:choice.last,restored:0,
      rawRounds:kept.length,rawCost,toolRounds,toolCost,historyLimit,historyTokens,
      beforeEstimate:fixedCost+historyTokens,afterEstimate:fixedCost+historyTokens,
      briefed:0,summarized:notes.size,cleared:0
    }};
  }
  const previousIds = new Set(previous.map(row => row.id));
  const recent = rounds.slice(-10).flat();
  const lastThree = new Set(rounds.slice(-3).flat().map(row => row.id));
  const fixedIds = settings.mode === 'fixed' && !force ? new Set(rounds.slice(-2).flat().map(row => row.id)) : new Set<string>();
  const base = recent.filter(row => row.kind === 'msg' || (searchable && (previousIds.has(row.id) || fixedIds.has(row.id))));
  for (const row of previous) if (!base.some(item => item.id === row.id) && (searchable || row.kind === 'msg')) base.push(row);
  base.sort((a, b) => a.seq - b.seq);
  const summaries = searchable ? db.prepare(`SELECT id,text,json_extract(source_ids,'$[1]') AS answer
    FROM round_summaries WHERE session_id=? AND status='done' ORDER BY at`).all(sessionId) as
    unknown as { id: string; text: string; answer: string }[] : [];
  const byAnswer = new Map(summaries.map(summary => [summary.answer, summary]));
  const compact = (row: ReplayRow): OutMsg => {
    const original = render(row);
    if (row.role !== 'assistant' || previousIds.has(row.id) || fixedIds.has(row.id)) return original;
    const summary = byAnswer.get(row.id);
    const limit = lastThree.has(row.id) ? 700 : 350;
    const refs = [...new Set(row.content.match(/\[[mstp]:[a-f0-9-]{8,36}\]/gi) ?? [])];
    if (summary) return { role: 'assistant', content: `历史摘要 [s:${summary.id}]：${summary.text}` + (refs.length ? '\n' + refs.join(' ') : '') };
    if (row.content.length <= limit) return original;
    return { role: 'assistant', content: `历史回复摘录 [m:${row.id}]：${row.content.slice(0, limit)}…` + (refs.length ? '\n' + refs.join(' ') : '') };
  };
  const prepared = historyForTurn(db, sessionId, base, previous, compact, fixed, toolDefinitions,
    question, relatedNames, window, searchable, settings, force);
  return { ...prepared, budget: { ...prepared.budget, mode: settings.mode, relevance: choice.last, restored: 0, forced: force } };
}
