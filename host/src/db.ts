/* SQLite 档案库 + bigram BM25 召回。内置 node:sqlite，零依赖。 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { LlmErrorKind } from './llm.ts';
import type { ArchiveFilters } from './archive-query.ts';
import { ensureKnowledgeMapColumns } from './knowledge-map.ts';
import { ensureRelationTable } from './relations.ts';
import { saveFact, type FactInput } from './tag-facts.ts';
import { ensurePersonalGlossary } from './personal-glossary.ts';
import { ensureSpecialMarks } from './special-marks.ts';
import type { SpecialMark } from './special-marks.ts';
import type { PassageRelation } from './relations.ts';

export interface MsgRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  at: number;
  source: string;
  tool_name: string | null;
  meta: string | null;
  kind: string;
  call_id: string | null;
  /* ''=正常；'interrupted'=客户端打断的半截可见文本（GPT 审查 #3：落档但带状态，不进上下文/召回） */
  status: string;
}

/* 回放行：rowid 当独立顺序号 */
export interface ReplayRow extends MsgRow {
  seq: number;
}

let db: DatabaseSync | null = null;

export function open(path: string): DatabaseSync {
  if (db) return db;
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER)');
  const sessionCols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(c => c.name));
  if (!sessionCols.has('number')) db.exec('ALTER TABLE sessions ADD COLUMN number INTEGER');
  if (!sessionCols.has('counterpart')) db.exec("ALTER TABLE sessions ADD COLUMN counterpart TEXT NOT NULL DEFAULT ''");
  if (!sessionCols.has('searchable')) db.exec('ALTER TABLE sessions ADD COLUMN searchable INTEGER NOT NULL DEFAULT 1');
  if (!sessionCols.has('ai_preferences')) db.exec('ALTER TABLE sessions ADD COLUMN ai_preferences INTEGER NOT NULL DEFAULT 1');
  if (!sessionCols.has('memory_strength')) db.exec('ALTER TABLE sessions ADD COLUMN memory_strength INTEGER NOT NULL DEFAULT 1 CHECK(memory_strength BETWEEN 0 AND 3)');
  if (!sessionCols.has('web_search')) db.exec('ALTER TABLE sessions ADD COLUMN web_search INTEGER NOT NULL DEFAULT 0');
  if (!sessionCols.has('memory_search')) {
    db.exec('ALTER TABLE sessions ADD COLUMN memory_search INTEGER NOT NULL DEFAULT 1; UPDATE sessions SET memory_search = searchable');
  }
  if (!sessionCols.has('archive_parent')) db.exec('ALTER TABLE sessions ADD COLUMN archive_parent TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_number ON sessions(number)');
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
    at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'chat', tool_name TEXT, meta TEXT,
    kind TEXT NOT NULL DEFAULT 'msg', call_id TEXT)`);
  /* 老档案补列：kind 区分正常消息 msg / 工具调用声明 tool_call / 工具结果 tool_result */
  const cols = db.prepare('PRAGMA table_info(messages)').all() as { name: string }[];
  const hasCol = (name: string): boolean => cols.some(c => c.name === name);
  if (!hasCol('kind')) db.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'msg'");
  if (!hasCol('call_id')) db.exec('ALTER TABLE messages ADD COLUMN call_id TEXT');
  if (!hasCol('status')) db.exec("ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_messages_session_at ON messages (session_id, at)');
  /* L1 每轮小摘要（M2a）：原文无损，摘要只是附加视图；keywords/source_ids 存 JSON 数组。 */
  db.exec(`CREATE TABLE IF NOT EXISTS round_summaries (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, at INTEGER NOT NULL,
    text TEXT NOT NULL, keywords TEXT NOT NULL DEFAULT '[]', source_ids TEXT NOT NULL DEFAULT '[]')`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_round_summaries_session_at ON round_summaries (session_id, at)');
  /* src_at = 引用消息的原始时间（整理时间 at 与出处时间分开，GPT 审查 #2：按「昨天聊的」查要按 src_at 过滤） */
  const rcols = db.prepare('PRAGMA table_info(round_summaries)').all() as { name: string }[];
  if (!rcols.some(c => c.name === 'src_at')) db.exec('ALTER TABLE round_summaries ADD COLUMN src_at INTEGER');
  /* 摘要可续做（GPT 审查后续）：status pending/done/none/failed。老行补成 done；
     attempts 记失败次数，到上限转 failed 终态，不再无限重试。 */
  if (!rcols.some(c => c.name === 'status')) db.exec("ALTER TABLE round_summaries ADD COLUMN status TEXT NOT NULL DEFAULT 'done'");
  if (!rcols.some(c => c.name === 'attempts')) db.exec('ALTER TABLE round_summaries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
  if (!rcols.some(c => c.name === 'failures')) db.exec("ALTER TABLE round_summaries ADD COLUMN failures TEXT NOT NULL DEFAULT '[]'");
  /* L2 整理闸门（GPT 审查：让整理可以安全重跑）：topics_at=0 表示还没进过主题整理；
     默认只整理新摘要，重算才动全部 done。 */
  if (!rcols.some(c => c.name === 'topics_at')) db.exec('ALTER TABLE round_summaries ADD COLUMN topics_at INTEGER NOT NULL DEFAULT 0');
  /* L2 最小主题（GPT 审查后续）：稳定 ID + 别名 + 短概况；topic_links 挂 L1/L0 引用，
     label 带归属（原说法/改口说法/AI 提议未确认/正常引用），改口前后与归属都看得见。 */
  db.exec(`CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]',
    gist TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`);
  /* topic_links v2（GPT 审查：重算后旧证据残留）：src = 拥有这条挂接的摘要 ID。
     每条摘要拥有自己的一份主题+证据关系；重算按 src 整份替换，别的摘要还引用的原文继续显示。
     老库没有 src 列：drop 重建（旧挂接无法可靠归属，直接清掉，topics_at 归零让下次整理重建）。 */
  const tcols = db.prepare('PRAGMA table_info(topic_links)').all() as { name: string }[];
  if (!tcols.length) {
    db.exec(`CREATE TABLE topic_links (
      topic_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, src TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
      PRIMARY KEY (topic_id, kind, target_id, src))`);
  } else if (!tcols.some(c => c.name === 'src')) {
    db.exec('DROP TABLE topic_links');
    db.exec(`CREATE TABLE topic_links (
      topic_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, src TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
      PRIMARY KEY (topic_id, kind, target_id, src))`);
    db.exec('UPDATE round_summaries SET topics_at = 0');
  }
  const topicCols = db.prepare('PRAGMA table_info(topics)').all() as { name: string }[];
  if (!topicCols.some(c => c.name === 'session_id')) {
    db.exec(`ALTER TABLE topics ADD COLUMN session_id TEXT;
      UPDATE topics SET session_id = (
        SELECT CASE WHEN count(DISTINCT r.session_id) = 1 THEN min(r.session_id) END
        FROM topic_links l JOIN round_summaries r ON l.target_id = r.id
        WHERE l.topic_id = topics.id AND l.kind = 'l1'
      );`);
  }
  /* 单次生成（docs/gpt/single-pass-topics.md）：两类标签 + 挂接权重。
     classic_nodes = 经典分类受控词表（名由词表维护，模型按 ID 选择）；
     personal_terms = 个人短词表（短名 + 别名常驻上下文；usage 是独立字段的可选一句用法说明，
     选中或有歧义时再读取，不进常驻上下文）；
     topic_labels = 每条「主题—标签」挂接，weight 整数 1–3（3=主题核心，2=直接相关，1=背景关联），
     同一标签在不同主题下可有不同权重；src = 拥有这条挂接的摘要 ID，重算按 src 整份替换。 */
  /* 分类节点表：经典分类与个人分类同表，kind 区分（'classic' | 'personal'）；稳定 ID 与路径不变。
     parent_id 保留通用分类种子的父节点引用（供后续 UI 用）；老库缺列时由 seedClassicTree 补。 */
  db.exec(`CREATE TABLE IF NOT EXISTS classic_nodes (
    id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'classic',
    parent_id TEXT, created_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS personal_terms (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, aliases TEXT NOT NULL DEFAULT '[]',
    usage TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS topic_labels (
    topic_id TEXT NOT NULL, label_kind TEXT NOT NULL, label_id TEXT NOT NULL,
    weight INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
    PRIMARY KEY (topic_id, label_kind, label_id, src))`);
  /* 老库修正可反复运行：先补 kind 列（旧表即使为空也先补），再播种；open() 每次启动调用。 */
  fixClassificationSeed(db);
  /* 受控分类初始方向（docs/QWEN.md）：「哲学 → 人格同一性」是经典分类；
     「写作母题 → 回声与延续」是个人分类示例（docs/QWEN.md 第 22 行如此归属；
     此前误列为经典，见 docs/gpt/classification-fix-and-rerun.md，种子已修正）。 */
  const nodeCount = (db.prepare('SELECT COUNT(*) AS n FROM classic_nodes').get() as { n: number }).n;
  if (!nodeCount) {
    const seed: [string, string, string][] = [
      ['philosophy/personal-identity', '哲学 → 人格同一性', 'classic'],
      ['writing/echo-continuation', '写作母题 → 回声与延续', 'personal'],
    ];
    const now = Date.now();
    for (const [id, path, kind] of seed) {
      db.prepare('INSERT OR IGNORE INTO classic_nodes (id, path, kind, created_at) VALUES (?,?,?,?)').run(id, path, kind, now);
    }
  }
  /* 通用分类基础词表（UNESCO 节选）幂等补齐：新库与老库（哪怕已有一个经典节点）都走这里；
     已有节点不被覆盖，个人分类示例不在通用种子内。 */
  seedClassicTree(db);
  ensureKnowledgeMapColumns(db);
  ensureRelationTable(db);
  ensurePersonalGlossary(db);
  ensureSpecialMarks(db);
  return db;
}

/* 通用分类基础词表种子（host/src/basic-classification-seed.json，UNESCO Thesaurus 节选，
   CC-BY-SA-3.0-IGO，许可归属随种子文件保留）。幂等：
   - 老表先补 parent_id 列（即使为空也先补）；
   - INSERT OR IGNORE 补缺失节点：已有节点（如老库的 philosophy/personal-identity）
     保留原路径、kind 与全部挂接/证据；
   - 已有节点 parent_id 为空时回填种子的 parentId（供后续 UI；根节点保持 NULL）；
   - 重复运行结果不变。返回本次新增的节点数。 */
const CLASSIFICATION_SEED_FILE = join(dirname(fileURLToPath(import.meta.url)), 'basic-classification-seed.json');
export function seedClassicTree(d: DatabaseSync): number {
  const cols = d.prepare('PRAGMA table_info(classic_nodes)').all() as { name: string }[];
  if (!cols.some(c => c.name === 'parent_id')) d.exec('ALTER TABLE classic_nodes ADD COLUMN parent_id TEXT');
  const seed = JSON.parse(readFileSync(CLASSIFICATION_SEED_FILE, 'utf8')) as
    { nodes: { id: string; parentId: string | null; path: string; kind?: string }[] };
  const ins = d.prepare('INSERT OR IGNORE INTO classic_nodes (id, path, kind, parent_id, created_at) VALUES (?,?,?,?,?)');
  const backfill = d.prepare('UPDATE classic_nodes SET parent_id = ? WHERE id = ? AND parent_id IS NULL');
  const now = Date.now();
  let added = 0;
  for (const n of seed.nodes) {
    added += Number(ins.run(n.id, n.path, n.kind ?? 'classic', n.parentId ?? null, now).changes);
    backfill.run(n.parentId ?? null, n.id);
  }
  return added;
}

/* 分类种子修正（docs/gpt/classification-fix-and-rerun.md「先修分类」）：
   - 老库补 kind 列（经典/个人分类节点同表，kind 区分，稳定 ID 与路径不变）；
   - 把误列为经典的预置项「写作母题 → 回声与延续」归回个人分类；
   - 其已有挂接 label_kind 从 classic 迁到 personal；主题、证据、src 与权重原样保留。
   只动这一个预置项；新库种子已是正确归属，重复运行结果不变。 */
export function fixClassificationSeed(d: DatabaseSync): void {
  const cols = d.prepare('PRAGMA table_info(classic_nodes)').all() as { name: string }[];
  if (!cols.some(c => c.name === 'kind')) d.exec("ALTER TABLE classic_nodes ADD COLUMN kind TEXT NOT NULL DEFAULT 'classic'");
  d.exec("UPDATE classic_nodes SET kind = 'personal' WHERE id = 'writing/echo-continuation'");
  /* 同键碰撞幂等：若同一 (topic, label, src) 已同时存在 personal 行，先删 personal 再迁 classic，
     避免主键冲突；保留的是 classic 行的权重与来源（src 不动）。 */
  d.exec(`DELETE FROM topic_labels WHERE label_kind = 'personal' AND label_id = 'writing/echo-continuation'
    AND EXISTS (SELECT 1 FROM topic_labels c WHERE c.label_kind = 'classic' AND c.label_id = 'writing/echo-continuation'
                AND c.topic_id = topic_labels.topic_id AND c.src = topic_labels.src)`);
  d.exec("UPDATE topic_labels SET label_kind = 'personal' WHERE label_kind = 'classic' AND label_id = 'writing/echo-continuation'");
}

export function ensureSession(d: DatabaseSync, id: string, title?: string): void {
  d.prepare('INSERT OR IGNORE INTO sessions (id, title, created_at) VALUES (?, ?, ?)').run(id, title ?? null, Date.now());
}

export function listSessions(d: DatabaseSync, id?: string) {
  // Read-only snapshots may predate the web search toggle.
  const hasParent = d.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='archive_parent'").get();
  const hasStrength = d.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='memory_strength'").get();
  const hasPreferences = d.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='ai_preferences'").get();
  const hasWebSearch = d.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='web_search'").get();
  return d.prepare(`SELECT s.id, s.number, s.title, s.counterpart, s.searchable, s.memory_search AS memorySearch,
    ${hasPreferences ? 's.ai_preferences' : '0'} AS aiPreferences,
    ${hasStrength ? 's.memory_strength' : '1'} AS memoryStrength,
    ${hasWebSearch ? 's.web_search' : '0'} AS webSearch,
    ${hasParent ? '(SELECT count(*) FROM sessions branch WHERE branch.archive_parent = s.id)' : '0'} AS branches,
    s.created_at AS createdAt, min(m.at) AS firstAt, max(m.at) AS lastAt
    FROM sessions s LEFT JOIN messages m ON m.session_id = s.id AND m.kind = 'msg'
    WHERE s.number IS NOT NULL AND (? IS NULL OR s.id = ?)
    GROUP BY s.id ORDER BY s.number`).all(id ?? null, id ?? null);
}

// 编号仅用于展示。按不可变 ID 删除，隐藏的导入分支归属同一个对话。
export function deleteConversation(d: DatabaseSync, expected: Record<string, unknown>) {
  d.exec('BEGIN IMMEDIATE');
  try {
    const row = listSessions(d, String(expected.id))[0];
    if (!row || ['id','number','title','lastAt','branches'].some(k => row[k] !== expected[k])) {
      d.exec('ROLLBACK');
      return null;
    }
    d.exec('CREATE TEMP TABLE removing_sessions (id TEXT PRIMARY KEY)');
    d.prepare('INSERT INTO removing_sessions SELECT id FROM sessions WHERE id=? OR archive_parent=?').run(row.id, row.id);
    const s = '(SELECT id FROM removing_sessions)';
    const m = '(SELECT id FROM messages WHERE session_id IN ' + s + ')';
    const r = '(SELECT id FROM round_summaries WHERE session_id IN ' + s + ')';
    const t = '(SELECT id FROM topics WHERE session_id IN ' + s + ')';
    const images = d.prepare('SELECT id,mime FROM chat_images WHERE session_id IN ' + s).all() as {id:string; mime:string}[];
    const has = (name:string) => d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (has('import_session')) {
      const ids = '(SELECT id FROM import_session WHERE session_id IN ' + s + ')';
      for (const table of ['import_node','import_attachment']) if (has(table)) d.exec('DELETE FROM ' + table + ' WHERE source_id IN ' + ids);
      d.exec('DELETE FROM import_session WHERE session_id IN ' + s);
    }
    if (has('reply_regenerations')) d.exec('DELETE FROM reply_regenerations WHERE reply_id IN ' + m);
    d.exec(`
      DELETE FROM special_marks WHERE src IN ${r} OR message_id IN ${m};
      DELETE FROM topic_relations WHERE src IN ${r} OR topic_id IN ${t} OR message_id IN ${m} OR target_message_id IN ${m};
      DELETE FROM topic_links WHERE topic_id IN ${t} OR src IN ${r}
        OR (kind='l0' AND target_id IN ${m}) OR (kind='l1' AND target_id IN ${r});
      DELETE FROM topic_labels WHERE topic_id IN ${t} OR src IN ${r};
      DELETE FROM personal_term_links WHERE evidence_id IN ${m};
      DELETE FROM chat_images WHERE session_id IN ${s};
      DELETE FROM topics WHERE session_id IN ${s};
      DELETE FROM round_summaries WHERE session_id IN ${s};
      DELETE FROM messages WHERE session_id IN ${s};
      CREATE TABLE IF NOT EXISTS deleted_session_numbers(number INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO deleted_session_numbers SELECT number FROM sessions WHERE id IN ${s} AND number IS NOT NULL;
      DELETE FROM sessions WHERE id IN ${s};
      DROP TABLE removing_sessions;
      COMMIT;`);
    return images;
  } catch (err) { d.exec('ROLLBACK'); throw err; }
}

export function createSession(d: DatabaseSync, title: string, counterpart: string) {
  const id = randomUUID();
  const lastDeleted = d.prepare("SELECT 1 FROM sqlite_master WHERE name='deleted_session_numbers'").get()
    ? d.prepare('SELECT max(number) n FROM deleted_session_numbers').get()?.n ?? 0 : 0;
  d.prepare(`INSERT INTO sessions (id, title, created_at, number, counterpart)
    SELECT ?, ?, ?, max(100, ?, coalesce(max(number), 100)) + 1, ? FROM sessions WHERE number >= 101`)
    .run(id, title, Date.now(), lastDeleted, counterpart);
  return listSessions(d, id)[0];
}

export function sessionSearchable(d: DatabaseSync, id: string): boolean {
  const row = d.prepare(`SELECT coalesce(parent.searchable, s.searchable) AS enabled
    FROM sessions s LEFT JOIN sessions parent ON parent.id = s.archive_parent WHERE s.id = ?`)
    .get(id) as { enabled: number } | undefined;
  return row?.enabled !== 0;
}

export function sessionWebSearch(d: DatabaseSync, id: string): boolean {
  return d.prepare(`SELECT coalesce(parent.web_search, s.web_search) AS enabled
    FROM sessions s LEFT JOIN sessions parent ON parent.id = s.archive_parent WHERE s.id = ?`).get(id)?.enabled === 1;
}

export function sessionMemoryStrength(d: DatabaseSync, id: string): number {
  const row = d.prepare(`SELECT coalesce(parent.memory_strength, s.memory_strength) AS strength
    FROM sessions s LEFT JOIN sessions parent ON parent.id = s.archive_parent WHERE s.id = ?`).get(id);
  return Number(row?.strength ?? 1);
}

export function sessionMemorySearch(d: DatabaseSync, id: string): boolean {
  const row = d.prepare(`SELECT coalesce(parent.memory_search, s.memory_search) AS enabled
    FROM sessions s LEFT JOIN sessions parent ON parent.id = s.archive_parent WHERE s.id = ?`)
    .get(id) as { enabled: number } | undefined;
  return row?.enabled !== 0;
}

interface ArchiveConversation {
  id: string;
  number: number | null;
  title: string | null;
  counterpart: string;
}

export function archiveConversation(d: DatabaseSync, id: string | null): ArchiveConversation | null {
  if (!id) return null;
  return (d.prepare(`SELECT owner.id, owner.number, owner.title, owner.counterpart
    FROM sessions s JOIN sessions owner ON owner.id = coalesce(s.archive_parent, s.id) WHERE s.id = ?`)
    .get(id) as unknown as ArchiveConversation | undefined) ?? null;
}

export function messageAttribution(d: DatabaseSync, row: MsgRow) {
  const conversation = archiveConversation(d, row.session_id);
  const importedAuthor = row.source === 'deepseek-web' ? 'DeepSeek' : null;
  let author: string | undefined;
  if (row.meta) {
    try {
      const value = JSON.parse(row.meta)?.author;
      if (typeof value === 'string' && value.trim()) author = value;
    } catch { /* 老档案的 meta 可能为空或非 JSON */ }
  }
  const speaker = row.role === 'user' ? '用户'
    : row.role === 'assistant' ? importedAuthor ?? author ?? (conversation?.counterpart || '档案助手')
    : row.tool_name ?? row.role;
  return { speaker, conversation, source: row.source };
}

type MessageOptions = { toolName?: string; source?: string; meta?: unknown; kind?: string; callId?: string; status?: string };

export function makeMessage(
  sessionId: string, role: string, content: string, opts: MessageOptions = {},
): MsgRow {
  return {
    id: randomUUID(), session_id: sessionId, role, content, at: Date.now(),
    source: opts.source ?? 'chat', tool_name: opts.toolName ?? null,
    meta: opts.meta == null ? null : JSON.stringify(opts.meta),
    kind: opts.kind ?? 'msg', call_id: opts.callId ?? null, status: opts.status ?? '',
  };
}

export function addMessage(
  d: DatabaseSync,
  sessionId: string,
  role: string,
  content: string,
  opts: MessageOptions = {},
): MsgRow {
  const row = makeMessage(sessionId, role, content, opts);
  d.prepare('INSERT INTO messages (id, session_id, role, content, at, source, tool_name, meta, kind, call_id, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.id, row.session_id, row.role, row.content, row.at, row.source, row.tool_name, row.meta, row.kind, row.call_id, row.status);
  return row;
}

/* 上下文回放只取正常消息行；工具调用声明/工具结果走 /api/replay 或按需取回。 */
export function recentRows(d: DatabaseSync, sessionId: string, n: number): MsgRow[] {
  return d.prepare("SELECT * FROM messages WHERE session_id = ? AND kind = 'msg' AND role != 'tool' AND status <> 'interrupted' ORDER BY rowid DESC LIMIT ?")
    .all(sessionId, n)
    .reverse() as MsgRow[];
}

export function getMessage(d: DatabaseSync, id: string): MsgRow | undefined {
  return d.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MsgRow | undefined;
}

export function nearbyUserMessages(d: DatabaseSync, anchor: MsgRow, direction: 'before' | 'after', limit: number): { id: string; content: string; at: number }[] {
  return nearbyMessages(d, anchor, direction, limit).map(({ id, content, at }) => ({ id, content, at }));
}

export function nearbyMessages(d: DatabaseSync, anchor: MsgRow, direction: 'before' | 'after', limit: number, includeAssistant = false): MsgRow[] {
  const cmp = direction === 'before' ? '<' : '>';
  const order = direction === 'before' ? 'DESC' : 'ASC';
  const rows = d.prepare(`SELECT * FROM messages
    WHERE session_id = ? AND kind = 'msg' AND ${includeAssistant ? "role IN ('user','assistant')" : "role = 'user'"} AND status <> 'interrupted'
    AND (at, rowid) ${cmp} (?, (SELECT rowid FROM messages WHERE id = ?))
    ORDER BY at ${order}, rowid ${order} LIMIT ?`)
    .all(anchor.session_id, anchor.at, anchor.id, limit) as MsgRow[];
  return direction === 'before' ? rows.reverse() : rows;
}

export function allRows(d: DatabaseSync): MsgRow[] {
  return d.prepare('SELECT * FROM messages ORDER BY at').all() as MsgRow[];
}

/* 分词：拉丁词 + 中文字符 bigram（对「示例城」这类自造词，无需分词器也鲁棒）。 */
export function tokenize(text: string): string[] {
  const s = text.toLowerCase();
  const out: string[] = [];
  for (const w of s.match(/[a-z0-9]+/g) ?? []) out.push(w);
  for (const run of s.match(/[一-鿿]+/g) ?? []) {
    if (run.length === 1) { out.push(run); continue }
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

export interface Hit {
  id: string;
  sessionId: string;
  at: number;
  role: string;
  score: number;
  snippet: string;
  exact?: boolean;
}

/* 全档案（或指定会话）BM25，再做相对截断：保留 score >= maxScore * ratio 的命中。
   注意：ratio 只是排序后的筛选，不能判断「有没有可靠命中」（见 REVIEW.md）。 */
/* 标签只沿同一来源的证据传递，防止同名主题跨轮串标。 */
export function archiveChips(d: DatabaseSync, layer: string, selection?: { kind: string; key: string }) {
  const target = layer === 'l0' ? "messages x ON x.id = l.target_id AND x.kind = 'msg' AND x.status <> 'interrupted' AND l.kind = 'l0'"
    : "round_summaries x ON x.id = l.target_id AND x.status = 'done' AND l.kind = 'l1'";
  const source = layer === 'l2' ? 'topic_labels a JOIN topics x ON x.id = a.topic_id'
    : `topic_labels a JOIN topic_links l ON l.topic_id = a.topic_id AND l.src = a.src
    JOIN ${target} JOIN topics t ON t.id = a.topic_id AND t.session_id = x.session_id`;
  const visible = layer === 'l2' ? `LEFT JOIN sessions s ON s.id = x.session_id LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE (coalesce(parent.searchable, s.searchable) = 1 OR EXISTS (SELECT 1 FROM topic_links k WHERE k.topic_id=x.id AND k.kind='k20'))`
    : `JOIN sessions s ON s.id = x.session_id LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE coalesce(parent.searchable, s.searchable) = 1`;
  const labels = `SELECT a.label_kind AS kind, a.label_id AS key, coalesce(p.name, n.path) AS name,
    a.at AS recent, x.id AS target FROM ${source}
    LEFT JOIN personal_terms p ON a.label_kind = 'personal' AND p.id = a.label_id
    LEFT JOIN classic_nodes n ON n.id = a.label_id
    ${visible} AND coalesce(p.name, n.path) IS NOT NULL`;
  const terms = layer === 'l0' ? '' : layer === 'l1'
    ? `UNION ALL SELECT 'keyword', trim(j.value), trim(j.value), x.at, x.id
       FROM round_summaries x, json_each(x.keywords) j ${visible}
       AND x.status = 'done' AND trim(j.value) <> ''`
    : `UNION ALL SELECT 'topic', x.name, x.name, x.at, x.id FROM topics x ${visible}`;
  const sql = `WITH chips AS (${labels} ${terms})`;
  if (selection) return d.prepare(`${sql} SELECT DISTINCT target FROM chips WHERE kind = ? AND key = ?`)
    .all(selection.kind, selection.key);
  return d.prepare(`${sql} SELECT kind, key, name FROM chips GROUP BY kind, key ORDER BY max(recent) DESC, name`).all();
}

export function search(
  d: DatabaseSync,
  query: string,
  top = 6,
  ratio = 0.85,
  opts: ArchiveFilters & { excludeIds?: string[]; prioritizeExact?: boolean; role?: 'user' | 'assistant' } = {},
): Hit[] {
  const qt = tokenize(query);
  const literal = opts.prioritizeExact ? query.trim().toLowerCase() : '';
  const dated = opts.from !== undefined || opts.until !== undefined;
  if (!opts.targetIds && !qt.length && !literal && (!dated || query.trim())) return [];
  const docs = d.prepare(`SELECT m.*, coalesce(parent.id, m.session_id) AS search_session_id
    FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
    LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE coalesce(parent.searchable, s.searchable, 1) = 1
    AND (? IS NULL OR coalesce(parent.id, m.session_id) = ?)
    AND (? IS NULL OR coalesce(parent.counterpart, s.counterpart) = ? COLLATE NOCASE)
    AND m.at >= ? AND m.at < ? AND m.status <> 'interrupted'
    AND (? IS NULL OR (m.role = ? AND m.kind = 'msg'))
    AND (m.kind = 'msg' OR (? = 0 AND m.kind = 'tool_result' AND coalesce(m.tool_name, '') NOT IN
      ('search_history', 'search_summaries', 'search_topics', 'read_message', 'read_summary', 'read_topic', 'read_personal_tag', 'browse_nodes', 'read_relations')))
    ${opts.targetIds ? 'AND m.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY m.at DESC, m.rowid`)
    .all(opts.sessionId ?? null, opts.sessionId ?? null, opts.counterpart ?? null, opts.counterpart ?? null,
      opts.from ?? 0, opts.until ?? Number.MAX_SAFE_INTEGER, opts.role ?? null, opts.role ?? null, Number(!qt.length), ...(opts.targetIds ? [JSON.stringify(opts.targetIds)] : [])) as unknown as (MsgRow & { search_session_id: string })[];
  const excluded = new Set(opts.excludeIds ?? []);
  const candidates = docs.filter(row => !excluded.has(row.id));
  const hit = (row: typeof candidates[number], score: number): Hit => {
    const match = literal ? row.content.toLowerCase().indexOf(literal) : -1;
    const start = Math.max(0, match - 64);
    const end = start + 240;
    const snippet = (start ? '…' : '') + row.content.slice(start, end) + (end < row.content.length ? '…' : '');
    return {
      id: row.id, sessionId: row.search_session_id, at: row.at, role: row.role, score, snippet,
      ...(literal ? { exact: match >= 0 } : {}),
    };
  };
  const offset = opts.offset ?? 0;
  if (!qt.length) return candidates.map(row => hit(row, 0))
    .filter(row => !literal || row.exact).slice(offset, offset + top);
  const n = candidates.length;
  if (!n) return [];
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const dfs = new Map<string, number>();
  let total = 0;
  for (const row of candidates) {
    const toks = tokenize(row.content);
    const m = new Map<string, number>();
    for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1);
    const seen = new Set<string>();
    for (const t of toks) if (!seen.has(t)) { seen.add(t); dfs.set(t, (dfs.get(t) ?? 0) + 1) }
    tfs.push(m);
    lens.push(toks.length);
    total += toks.length;
  }
  const avg = total / n;
  const k1 = 1.5;
  const b = 0.75;
  const scored: Hit[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const t of qt) {
      const tfv = tfs[i].get(t);
      if (!tfv) continue;
      const df = dfs.get(t) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      s += idf * (tfv * (k1 + 1)) / (tfv + k1 * (1 - b + b * (lens[i] / (avg || 1))));
    }
    if (s > 0 || literal) {
      const result = hit(candidates[i], s);
      if (s > 0 || result.exact) scored.push(result);
    }
  }
  if (!scored.length) return [];
  let max = 0;
  for (const h of scored) max = Math.max(max, h.score);
  const cut = ratio > 0 ? max * ratio : 0;
  return scored.filter(h => h.exact || h.score >= cut)
    .sort((x, y) => Number(!!y.exact) - Number(!!x.exact) || y.score - x.score).slice(offset, offset + top);
}

/* 完整回放：含工具调用声明与工具结果，rowid 当独立顺序号。 */
export function replayRows(d: DatabaseSync, sessionId: string, recent?: number): ReplayRow[] {
  const rows = (recent === undefined
    ? d.prepare('SELECT rowid AS seq, * FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId)
    : d.prepare(`WITH recent AS (SELECT rowid FROM messages WHERE session_id = ? AND kind = 'msg'
        AND status <> 'interrupted' ORDER BY rowid DESC LIMIT ?)
      SELECT rowid AS seq, * FROM messages WHERE session_id = ? AND status <> 'interrupted'
        AND rowid >= coalesce((SELECT min(rowid) FROM recent), 0) ORDER BY rowid`).all(sessionId, recent, sessionId)) as ReplayRow[];
  if (!d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'reply_regenerations'").get()) return rows;
  const versions = d.prepare(`SELECT r.reply_id, r.trace FROM reply_regenerations r
    JOIN messages m ON m.id = r.reply_id WHERE m.session_id = ? AND m.rowid >= ?
    AND r.rowid = (SELECT max(rowid) FROM reply_regenerations WHERE reply_id = m.id)`)
    .all(sessionId, rows[0]?.seq ?? 0) as { reply_id: string; trace: string }[];
  if (!versions.length) return rows;
  const traces = new Map(versions.map(row => [row.reply_id, JSON.parse(row.trace) as MsgRow[]]));
  const replay: ReplayRow[] = [];
  let tools: ReplayRow[] = [];
  for (const row of rows) {
    if (row.kind === 'tool_call' || row.kind === 'tool_result') {
      tools.push(row);
      continue;
    }
    const trace = traces.get(row.id);
    for (const [index, tool] of (trace ?? tools).entries()) {
      replay.push(trace ? { ...tool, seq: row.seq - (trace.length - index) / (trace.length + 1) } : tool as ReplayRow);
    }
    tools = [];
    replay.push(row);
  }
  return replay.concat(tools);
}

export function replaceReply(d: DatabaseSync, reply: ReplayRow, content: string, meta: unknown, trace: MsgRow[]): void {
  d.exec('BEGIN');
  try {
    d.exec(`CREATE TABLE IF NOT EXISTS reply_regenerations (
      reply_id TEXT NOT NULL, previous_content TEXT NOT NULL, previous_meta TEXT, trace TEXT NOT NULL, at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS reply_regenerations_reply ON reply_regenerations(reply_id);`);
    d.prepare('INSERT INTO reply_regenerations VALUES (?,?,?,?,?)')
      .run(reply.id, reply.content, reply.meta, JSON.stringify(trace), Date.now());
    d.prepare('UPDATE messages SET content = ?, meta = ? WHERE id = ?').run(content, JSON.stringify(meta), reply.id);
    const summaries = d.prepare(`SELECT id FROM round_summaries WHERE session_id = ?
      AND EXISTS (SELECT 1 FROM json_each(source_ids) WHERE value = ?)`).all(reply.session_id, reply.id) as { id: string }[];
    for (const { id } of summaries) {
      purgeSummaryLinks(d, id);
      d.prepare('DELETE FROM topic_relations WHERE src = ?').run(id);
      d.prepare('DELETE FROM special_marks WHERE src = ?').run(id);
      d.prepare("UPDATE round_summaries SET text = '', keywords = '[]', status = 'pending', topics_at = 0, attempts = 0 WHERE id = ?").run(id);
    }
    d.exec('COMMIT');
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

/* L1 每轮小摘要：text 一句话，keywords 方向类别，sourceIds 指回本轮原文；
   at = 整理（生成）时间，src_at = 引用消息的原始时间，二者分开（GPT 审查 #2）。 */
export function addRoundSummary(
  d: DatabaseSync,
  sessionId: string,
  v: { text: string; keywords: string[]; sourceIds: string[]; srcAt: number },
): void {
  d.prepare('INSERT INTO round_summaries (id, session_id, at, src_at, text, keywords, source_ids) VALUES (?,?,?,?,?,?,?)')
    .run(randomUUID(), sessionId, Date.now(), v.srcAt, v.text, JSON.stringify(v.keywords), JSON.stringify(v.sourceIds));
}

/* 摘要可续做：回答完成先登记 pending 行（原文与出处时间一直在 messages 里），
   空闲时批量整理；被抢占或失败留 pending 等下轮空闲重试。 */
export function addPendingSummary(
  d: DatabaseSync,
  sessionId: string,
  v: { sourceIds: string[]; srcAt: number },
): string {
  const id = randomUUID();
  d.prepare('INSERT INTO round_summaries (id, session_id, at, src_at, text, keywords, source_ids, status, attempts) VALUES (?,?,?,?,?,?,?,\'pending\',0)')
    .run(id, sessionId, Date.now(), v.srcAt, '', '[]', JSON.stringify(v.sourceIds));
  return id;
}

export interface SumTask { id: string; session_id: string; src_at: number | null; source_ids: string }

export function pendingSummaries(d: DatabaseSync): SumTask[] {
  return d.prepare(`SELECT r.id,r.session_id,r.src_at,r.source_ids FROM round_summaries r
    LEFT JOIN messages m ON m.id = json_extract(r.source_ids,'$[0]')
    WHERE r.status = 'pending' AND coalesce(m.source,'') <> 'chatgpt-export' ORDER BY r.at`).all() as SumTask[];
}

export function prepareManualSummaries(d: DatabaseSync, sessionId: string): (SumTask & { status: 'pending' | 'failed' })[] {
  const missing = d.prepare(`
    WITH turns AS (
      SELECT id AS reply, at, role, status, lag(id) OVER seq AS question,
        lag(role) OVER seq AS previous_role, lag(at) OVER seq AS question_at
      FROM messages WHERE session_id = ? AND source = 'chat' AND kind = 'msg' AND role IN ('user', 'assistant')
      WINDOW seq AS (ORDER BY at, rowid)
    )
    SELECT question, reply, question_at FROM turns
    WHERE role = 'assistant' AND status = '' AND previous_role = 'user'
      AND NOT EXISTS (SELECT 1 FROM round_summaries r WHERE r.session_id = ?
        AND json_extract(r.source_ids, '$[1]') = turns.reply)
    ORDER BY at`).all(sessionId, sessionId) as { question: string; reply: string; question_at: number }[];
  for (const row of missing) addPendingSummary(d, sessionId, { sourceIds: [row.question, row.reply], srcAt: row.question_at });
  return d.prepare(`SELECT id,session_id,src_at,source_ids,status FROM round_summaries
    WHERE session_id = ? AND status IN ('pending','failed') ORDER BY coalesce(src_at,at),at`).all(sessionId) as
    (SumTask & { status: 'pending' | 'failed' })[];
}

export function finishSummary(
  d: DatabaseSync,
  id: string,
  v: { text: string; keywords: string[]; status: 'done' | 'none' },
): void {
  d.prepare('UPDATE round_summaries SET text = ?, keywords = ?, status = ? WHERE id = ?')
    .run(v.text, JSON.stringify(v.keywords), v.status, id);
}

export interface SummaryFailure {
  reason: LlmErrorKind | 'timeout' | 'truncated' | 'empty' | 'invalid_format' | 'internal_error';
  elapsedMs: number;
  receivedChars: number;
  finishReason?: string;
  httpStatus?: number;
  formatStage?: 'source_messages' | 'summary_json' | 'summary_fields' | 'summary_topic' | 'term_match_json' | 'term_match_choices';
  formatDetail?: string;
  rawOutput?: string;
}

/* 失败原因、尝试计数和三次终态一起写入。旧记录无明细时保留原计数。 */
export function failSummaryAttempt(d: DatabaseSync, id: string, failure: SummaryFailure, expectedStatus: 'pending' | 'failed' = 'pending'): 'pending' | 'failed' | undefined {
  const row = d.prepare(`UPDATE round_summaries SET attempts = attempts + 1,
    failures = json_insert(failures, '$[#]', json_set(json(?), '$.attempt', attempts + 1, '$.at', ?)),
    status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END
    WHERE id = ? AND status = ? RETURNING status`)
    .get(JSON.stringify(failure), Date.now(), id, expectedStatus) as { status: 'pending' | 'failed' } | undefined;
  return row?.status;
}

type RecordedSummaryFailure = SummaryFailure & { attempt: number; at: number };

/* [s:ID] → 原文展开：摘要本体 + 出处消息全文（说话人、时间），模型工具与网页共用。 */
export function getSummaryWithSources(
  d: DatabaseSync,
  id: string,
): { id: string; sessionId: string; at: number; src_at: number | null; text: string; keywords: string[]; status: string; attempts: number; failures: RecordedSummaryFailure[]; sources: MsgRow[] } | null {
  const row = d.prepare('SELECT * FROM round_summaries WHERE id = ?').get(id) as
    | { id: string; session_id: string; at: number; src_at: number | null; text: string; keywords: string; source_ids: string; status: string; attempts: number; failures: string }
    | undefined;
  if (!row) return null;
  const sources = (JSON.parse(row.source_ids || '[]') as string[])
    .map(s => getMessage(d, s))
    .filter((r): r is MsgRow => !!r);
  return {
    id: row.id,
    sessionId: row.session_id,
    at: row.at,
    src_at: row.src_at,
    text: row.text,
    keywords: JSON.parse(row.keywords || '[]') as string[],
    status: row.status,
    attempts: row.attempts,
    failures: JSON.parse(row.failures) as RecordedSummaryFailure[],
    sources,
  };
}

/* ── L2 最小主题 ─────────────────────────────────────────────── */
export interface TopicRow { id: string; name: string; aliases: string[]; gist: string; at: number; sessionId: string | null }

/* 同名主题复用（稳定 ID）；新名字是某主题的别名、或新别名是某主题名时也复用（GPT 审查：
   用别名当新主题名会分配另一个 ID）；别名合并去重；gist 有值才更新。 */
export function findTopic(d: DatabaseSync, name: string, aliases: string[], sessionId: string | null) {
  const all = d.prepare('SELECT * FROM topics WHERE session_id IS ?').all(sessionId) as { id: string; name: string; aliases: string; gist: string; at: number }[];
  const title = name.trim();
  return all.find(t => t.name === title) ?? all.find(t => {
    const existingAliases = JSON.parse(t.aliases || '[]') as string[];
    return existingAliases.includes(title) || aliases.includes(t.name);
  });
}

export function upsertTopic(d: DatabaseSync, name: string, aliases: string[], gist?: string, sessionId: string | null = null): TopicRow {
  const row = findTopic(d, name, aliases, sessionId);
  if (row) {
    const merged = [...new Set([...(JSON.parse(row.aliases || '[]') as string[]), ...aliases])];
    d.prepare("UPDATE topics SET aliases = ?, gist = CASE WHEN ? = '' THEN gist ELSE ? END WHERE id = ?")
      .run(JSON.stringify(merged), gist ?? '', gist ?? '', row.id);
    return { id: row.id, name: row.name, aliases: merged, gist: gist && gist !== '' ? gist : row.gist, at: row.at, sessionId };
  }
  const id = randomUUID();
  const at = Date.now();
  d.prepare('INSERT INTO topics (id, name, aliases, gist, at, session_id) VALUES (?,?,?,?,?,?)')
    .run(id, name, JSON.stringify([...new Set(aliases)]), gist ?? '', at, sessionId);
  return { id, name, aliases: [...new Set(aliases)], gist: gist ?? '', at, sessionId };
}

/* src = 拥有这条挂接的摘要 ID（l1 时 target 即摘要本身；l0 时 target 是该摘要的证据原话）。 */
export function linkTopic(d: DatabaseSync, topicId: string, kind: 'l1' | 'l0', targetId: string, label: string, src: string): void {
  d.prepare('INSERT OR IGNORE INTO topic_links (topic_id, kind, target_id, src, label, at) VALUES (?,?,?,?,?,?)')
    .run(topicId, kind, targetId, src, label, Date.now());
}

/* 重算整份替换（GPT 审查：整理结果改变时旧链接残留）：按 src 删掉这条摘要名下的全部挂接
   （跨所有主题与标签），再写新的。某条原文若还被别的摘要引用（别的 src），继续显示。 */
export function purgeSummaryLinks(d: DatabaseSync, summaryId: string, preserveLabels = false): void {
  d.prepare("DELETE FROM topic_links WHERE src = ? OR (src = '' AND kind = 'l1' AND target_id = ?)")
    .run(summaryId, summaryId);
  if (!preserveLabels) d.prepare('DELETE FROM topic_labels WHERE src = ?').run(summaryId);
}

/* ── 单次生成：两类标签词表与带权挂接 ─────────────────────────── */
/* 分类节点词表：经典候选只取 kind='classic'；个人分类节点（kind='personal'）进个人候选。
   不传 kind 时返回全部（含 kind/parentId 字段），供迁移核对与检索展开用。 */
export function listClassicNodes(d: DatabaseSync, kind?: 'classic' | 'personal'): { id: string; path: string; kind: string; parentId: string | null }[] {
  return ((kind
    ? d.prepare('SELECT id, path, kind, parent_id FROM classic_nodes WHERE kind = ? ORDER BY path').all(kind)
    : d.prepare('SELECT id, path, kind, parent_id FROM classic_nodes ORDER BY path').all()) as
    { id: string; path: string; kind: string; parent_id: string | null }[])
    .map(n => ({ id: n.id, path: n.path, kind: n.kind, parentId: n.parent_id }));
}

/* 个人短词表：常驻上下文只取 id/name/aliases（稳定顺序）；usage 是独立字段，按需再读。 */
export function listPersonalTerms(d: DatabaseSync): { id: string; name: string; aliases: string[]; usage: string }[] {
  return (d.prepare('SELECT id, name, aliases, usage FROM personal_terms ORDER BY created_at, id').all() as
    { id: string; name: string; aliases: string; usage: string }[])
    .map(row => ({ id: row.id, name: row.name, aliases: JSON.parse(row.aliases || '[]') as string[], usage: row.usage }));
}

export function listTopicPersonalTerms(d: DatabaseSync, topicId: string): { id: string; name: string; aliases: string[]; usage: string }[] {
  return (d.prepare(`SELECT DISTINCT p.id, p.name, p.aliases, p.usage
    FROM topic_labels l JOIN personal_terms p ON p.id = l.label_id
    WHERE l.topic_id = ? AND l.label_kind = 'personal' ORDER BY p.name, p.id`).all(topicId) as
    { id: string; name: string; aliases: string; usage: string }[])
    .map(row => ({ ...row, aliases: JSON.parse(row.aliases || '[]') as string[] }));
}

export function addPersonalTerm(d: DatabaseSync, name: string, aliases: string[] = [], usage = ''): { id: string; name: string } {
  const id = randomUUID();
  d.prepare('INSERT OR IGNORE INTO personal_terms (id, name, aliases, usage, created_at) VALUES (?,?,?,?,?)')
    .run(id, name.trim(), JSON.stringify([...new Set(aliases.map(a => a.trim()).filter(Boolean))]), usage.trim(), Date.now());
  return { id, name: name.trim() };
}

export function setPersonalTermUsage(d: DatabaseSync, id: string, usage: string): boolean {
  return d.prepare('UPDATE personal_terms SET usage = ? WHERE id = ?').run(usage.trim(), id).changes > 0;
}

/* 标签挂接：权重整数 1–3，按挂接存；同键重挂时更新权重（整份替换前先 purge，正常不会撞键）。 */
export function linkTopicLabel(d: DatabaseSync, topicId: string, kind: 'classic' | 'personal', labelId: string, weight: number, src: string): void {
  const w = Math.min(3, Math.max(1, Math.round(weight)));
  d.prepare(`INSERT INTO topic_labels (topic_id, label_kind, label_id, weight, src, at) VALUES (?,?,?,?,?,?)
    ON CONFLICT (topic_id, label_kind, label_id, src) DO UPDATE SET weight = excluded.weight, at = excluded.at`)
    .run(topicId, kind, labelId, w, src, Date.now());
}

export interface TopicPlanItem {
  name: string;
  aliases: string[];
  gist: string;
  evidence: string[]; /* 已按会话边界校验过的原话 ID */
  relations?: PassageRelation[];
  classic: { nodeId: string; weight: number }[];
  /* personal 的 ref 可以是标签 ID、短名或别名；解析在事务内做，确有新概念才建词。 */
  personal: { ref: string; weight: number; usage?: string; facts?: FactInput[] }[];
}

/* 单次生成提交（docs/gpt/single-pass-topics.md）：摘要与主题、分类挂接、权重一起落档。
   校验都过了才 BEGIN，一次事务提交，任何一步出错整体回滚；按 src 整份替换旧挂接。
   topics_at 在此置为当前时间：新回合不再由空闲 worker 补跑第二次 L2。 */
export function commitSummaryWithTopics(
  d: DatabaseSync,
  id: string,
  v: { text: string; keywords: string[]; sessionId: string; topics: TopicPlanItem[]; specialMarks?: SpecialMark[] },
): { topics: number; links: number; labels: number } {
  const at = Date.now();
  d.exec('BEGIN');
  try {
    d.prepare("UPDATE round_summaries SET text = ?, keywords = ?, status = ?, topics_at = ? WHERE id = ?")
      .run(v.text, JSON.stringify(v.keywords), v.text ? 'done' : 'none', at, id);
    purgeSummaryLinks(d, id);
    d.prepare('DELETE FROM topic_relations WHERE src = ?').run(id);
    d.prepare('DELETE FROM special_marks WHERE src = ?').run(id);
    const insertMark = d.prepare('INSERT OR IGNORE INTO special_marks (src, message_id, quote, kind, emotion) VALUES (?,?,?,?,?)');
    for (const mark of v.specialMarks ?? []) insertMark.run(id, mark.message_id, mark.quote, mark.kind, mark.emotion);
    const insertRelation = d.prepare(`INSERT OR IGNORE INTO topic_relations
      (topic_id, src, message_id, quote, act, form, target_message_id, target_quote) VALUES (?,?,?,?,?,?,?,?)`);
    let topics = 0;
    let links = 0;
    let labels = 0;
    for (const t of v.topics) {
      const row = upsertTopic(d, t.name, t.aliases, t.gist, v.sessionId);
      topics++;
      linkTopic(d, row.id, 'l1', id, '', id);
      links++;
      for (const mid of t.evidence) { linkTopic(d, row.id, 'l0', mid, '', id); links++; }
      for (const relation of t.relations ?? []) {
        insertRelation.run(row.id, id, relation.message_id, relation.quote, relation.act, relation.form,
          relation.target_message_id, relation.target_quote);
      }
      for (const c of t.classic) { linkTopicLabel(d, row.id, 'classic', c.nodeId, c.weight, id); labels++; }
      for (const p of t.personal) {
        /* 解析不到就提议新词（模型输出即「确有新概念」的信号）；建词后再解析拿 ID。 */
        let termId = resolvePersonalTerm(d, p.ref);
        if (!termId) {
          addPersonalTerm(d, p.ref, [], p.usage);
          termId = resolvePersonalTerm(d, p.ref);
        } else if (p.usage) {
          const row = d.prepare('SELECT usage FROM personal_terms WHERE id = ?').get(termId) as { usage: string } | undefined;
          if (row && !row.usage.includes(p.usage)) {
            setPersonalTermUsage(d, termId, [row.usage, p.usage].filter(Boolean).join('\n\n'));
          }
        }
        if(termId) for(const fact of p.facts??[])saveFact(d,termId,fact);
        if (termId) { linkTopicLabel(d, row.id, 'personal', termId, p.weight, id); labels++; }
      }
    }
    d.exec('COMMIT');
    return { topics, links, labels };
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

/* 个人标签解析：先按 ID，再按短名/别名（去首尾空白、大小写不敏感）；个人分类节点
   （classic_nodes 里 kind='personal'）也属个人候选，按 ID 或完整路径引用时直接复用不另建词。
   找不到返回 null，由调用方决定是否提议新词（addPersonalTerm）。 */
export function resolvePersonalTerm(d: DatabaseSync, ref: string): string | null {
  const raw = ref.trim();
  if (!raw) return null;
  const byId = d.prepare('SELECT id FROM personal_terms WHERE id = ?').get(raw) as { id: string } | undefined;
  if (byId) return byId.id;
  const redirect = d.prepare('SELECT term_id FROM personal_term_redirects WHERE old_id = ?').get(raw) as
    { term_id: string } | undefined;
  if (redirect) return redirect.term_id;
  const node = d.prepare("SELECT id FROM classic_nodes WHERE kind = 'personal' AND (id = ? OR path = ?)")
    .get(raw, raw) as { id: string } | undefined;
  if (node) return node.id;
  const rows = d.prepare('SELECT id, name, aliases FROM personal_terms').all() as { id: string; name: string; aliases: string }[];
  const lower = raw.normalize('NFKC').toLowerCase();
  for (const row of rows) {
    if (row.name.normalize('NFKC').toLowerCase() === lower) return row.id;
  }
  for (const row of rows) {
    if ((JSON.parse(row.aliases || '[]') as string[]).some(a => a.normalize('NFKC').toLowerCase() === lower)) return row.id;
  }
  return null;
}

/* 引用前缀解析：模型常输出截断的 [m:35b595e8]；唯一前缀补成完整 ID（GPT 审查：截短引用网页点不开）。
   精确命中直接返回；≥8 位且唯一前缀匹配才补，否则 null。 */
export function resolveIdPrefix(d: DatabaseSync, kind: 'm' | 's' | 't', id: string): string | null {
  const table = kind === 'm' ? 'messages' : kind === 's' ? 'round_summaries' : 'topics';
  if (d.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id)) return id;
  if (id.length < 8 || !/^[0-9a-f-]+$/i.test(id)) return null;
  const rows = d.prepare(`SELECT id FROM ${table} WHERE id LIKE ? LIMIT 2`).all(`${id}%`) as { id: string }[];
  return rows.length === 1 ? rows[0].id : null;
}

export interface TopicHit {
  id: string; name: string; aliases: string[]; gist: string; score: number; at: number | null;
  sessionId: string | null; weight: number;
  /* 命中标签的最小展示数据：classic = 经典节点（显示路径），personal = 个人短词或个人分类节点。 */
  labels: { kind: string; id: string; name: string; weight: number }[];
}

/* 分类范围筛选（docs/gpt/classification-fix-and-rerun.md）：category 按标签种类；
   nodeIds 是已展开（父含子）的节点 ID，多选任一命中（OR）；
   与日期 / 对话编号 / 对手方等既有筛选叠加（AND）。 */
export interface TopicSearchFilters extends ArchiveFilters {
  includeK20?: boolean;
  category?: 'classic' | 'personal';
  nodeIds?: string[];
}

/* 分类节点选择展开： selections 可为节点 ID、完整路径或上级方向前缀
   （如「哲学」包含「哲学 → 人格同一性」；ID 前缀 philosophy/ 同理）；父含子，多选取并集。 */
export function expandNodeSelection(d: DatabaseSync, selections: string[]): string[] {
  const nodes = listClassicNodes(d);
  const ids = new Set<string>();
  for (const raw of selections) {
    const sel = String(raw ?? '').trim();
    if (!sel) continue;
    const lower = sel.toLowerCase();
    for (const n of nodes) {
      if (n.id === sel || n.path === sel || n.path.startsWith(`${sel} →`) || n.id.toLowerCase().startsWith(`${lower}/`)) ids.add(n.id);
    }
  }
  return [...ids];
}

/* 主题 BM25（name+aliases+gist）；相对截断，默认档位只带少量主题。
   权重接入排序（单次生成规格）：取该主题所有标签挂接的最大权重，做小幅加成
   （weight 2 → ×1.1，3 → ×1.2；无挂接不加成），只影响相关结果排序，
   聊天原话仍按时间展示；权重与邻域半径独立。
   分类范围：无关键词时只要给了日期或分类条件也可浏览（返回空词表分档，按时间倒序）。 */
export function searchTopics(d: DatabaseSync, query: string, top = 3, ratio = 0.5, opts: TopicSearchFilters = {}): TopicHit[] {
  const qt = tokenize(query);
  const dated = opts.from !== undefined || opts.until !== undefined;
  const nodeIds = opts.nodeIds ?? [];
  const hasCls = !!opts.category || nodeIds.length > 0;
  if (!opts.targetIds && !qt.length && (!dated || query.trim()) && !hasCls) return [];
  const nodeClause = nodeIds.length
    ? `AND EXISTS (SELECT 1 FROM topic_labels tl2 WHERE tl2.topic_id = t.id AND tl2.label_id IN (${nodeIds.map(() => '?').join(', ')}))`
    : '';
  const docs = d.prepare(`WITH evidence AS (
      SELECT l.topic_id, coalesce(r.src_at, r.at) AS source_at FROM topic_links l
      JOIN round_summaries r ON l.kind = 'l1' AND r.id = l.target_id AND r.status = 'done'
      UNION ALL
      SELECT l.topic_id, m.at FROM topic_links l
      JOIN messages m ON l.kind = 'l0' AND m.id = l.target_id AND m.status <> 'interrupted'
      ${opts.includeK20 ? "UNION ALL SELECT topic_id,nullif(at,0) FROM topic_links WHERE kind='k20'" : ''}
    ) SELECT t.id, t.name, t.aliases, t.gist, t.session_id, max(e.source_at) AS source_at,
      coalesce((SELECT max(tl.weight) FROM topic_labels tl WHERE tl.topic_id = t.id), 0) AS weight
    FROM topics t LEFT JOIN sessions s ON s.id = t.session_id
    LEFT JOIN sessions parent ON parent.id = s.archive_parent
    LEFT JOIN evidence e ON e.topic_id = t.id AND e.source_at >= ? AND e.source_at < ?
    WHERE (t.session_id IS NOT NULL ${opts.includeK20 ? "OR EXISTS (SELECT 1 FROM topic_links k WHERE k.topic_id=t.id AND k.kind='k20')" : ''}) AND coalesce(parent.searchable, s.searchable, 1) = 1
    AND (? IS NULL OR coalesce(parent.id, t.session_id) = ?)
    AND (? IS NULL OR coalesce(parent.counterpart, s.counterpart) = ? COLLATE NOCASE)
    AND (? = '' OR EXISTS (SELECT 1 FROM topic_labels tl WHERE tl.topic_id = t.id AND tl.label_kind = ?))
    ${nodeClause}
    ${opts.targetIds ? 'AND t.id IN (SELECT value FROM json_each(?))' : ''}
    GROUP BY t.id HAVING ? = 0 OR max(e.source_at) IS NOT NULL
    ORDER BY source_at DESC, t.id`)
    .all(opts.from ?? 0, opts.until ?? Number.MAX_SAFE_INTEGER, opts.sessionId ?? null, opts.sessionId ?? null,
      opts.counterpart ?? null, opts.counterpart ?? null, opts.category ?? '', opts.category ?? '',
      ...nodeIds, ...(opts.targetIds ? [JSON.stringify(opts.targetIds)] : []), Number(dated)) as
    { id: string; name: string; aliases: string; gist: string; source_at: number | null; session_id: string; weight: number }[];
  if (!docs.length) return [];
  const offset = opts.offset ?? 0;
  /* 命中标签的最小展示数据：经典节点显示路径，个人短词显示名称，个人分类节点回退路径。 */
  const labelMap = new Map<string, TopicHit['labels']>();
  const labelRows = d.prepare(`SELECT topic_id, label_kind, label_id, max(weight) AS weight FROM topic_labels WHERE topic_id IN (${docs.map(() => '?').join(', ')})
    GROUP BY topic_id, label_kind, label_id`)
    .all(...docs.map(r => r.id)) as { topic_id: string; label_kind: string; label_id: string; weight: number }[];
  const nodeNames = new Map(listClassicNodes(d).map(n => [n.id, n.path]));
  const termNames = new Map(listPersonalTerms(d).map(t => [t.id, t.name]));
  for (const lr of labelRows) {
    const name = lr.label_kind === 'classic'
      ? nodeNames.get(lr.label_id) ?? lr.label_id
      : termNames.get(lr.label_id) ?? nodeNames.get(lr.label_id) ?? lr.label_id;
    const arr = labelMap.get(lr.topic_id) ?? [];
    arr.push({ kind: lr.label_kind, id: lr.label_id, name, weight: lr.weight });
    labelMap.set(lr.topic_id, arr);
  }
  const boosted = (score: number, weight: number): number => score * (weight >= 2 ? 1 + 0.1 * (weight - 1) : 1);
  const hit = (r: typeof docs[number], score: number): TopicHit => ({
    id: r.id, name: r.name, aliases: JSON.parse(r.aliases || '[]') as string[], gist: r.gist,
    score: boosted(score, r.weight), at: r.source_at, sessionId: r.session_id, weight: r.weight,
    labels: labelMap.get(r.id) ?? [],
  });
  if (!qt.length) return docs.slice(offset, offset + top).map(row => hit(row, 0));
  const texts = docs.map(r => `${r.name} ${JSON.parse(r.aliases || '[]').join(' ')} ${r.gist}`);
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const dfs = new Map<string, number>();
  let total = 0;
  for (const t of texts) {
    const toks = tokenize(t);
    const m = new Map<string, number>();
    for (const x of toks) m.set(x, (m.get(x) ?? 0) + 1);
    const seen = new Set<string>();
    for (const x of toks) if (!seen.has(x)) { seen.add(x); dfs.set(x, (dfs.get(x) ?? 0) + 1) }
    tfs.push(m); lens.push(toks.length); total += toks.length;
  }
  const avg = total / docs.length || 1;
  const scored: TopicHit[] = [];
  docs.forEach((r, i) => {
    let s = 0;
    for (const q of new Set(qt)) {
      const df = dfs.get(q) ?? 0;
      if (!df) continue;
      const tf = tfs[i].get(q) ?? 0;
      if (!tf) continue;
      s += ((1.5 + 1) * tf) / (tf + 1.5 * (0.25 + 0.75 * lens[i] / avg)) * (Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)));
    }
    if (s > 0) scored.push(hit(r, s));
  });
  scored.sort((a, b) => b.score - a.score);
  const max = scored[0]?.score ?? 0;
  return scored.filter(h => h.score >= max * ratio).slice(offset, offset + top);
}

export interface TopicLinkView { kind: 'l1' | 'l0'; label: string; id: string; at: number | null; role?: string; text: string; speaker?: string; conversation?: ArchiveConversation | null }

/* 展开主题：概况 + 每条挂接（L1 摘要文本 / L0 原话全文，带说话人与时间）。 */
export function getTopicWithLinks(
  d: DatabaseSync,
  id: string,
  overview = false,
): { topic: TopicRow; links: TopicLinkView[] } | null {
  const row = d.prepare('SELECT * FROM topics WHERE id = ?').get(id) as
    | { id: string; name: string; aliases: string; gist: string; at: number; session_id: string | null } | undefined;
  if (!row) return null;
  const topic: TopicRow = { id: row.id, name: row.name, aliases: JSON.parse(row.aliases || '[]') as string[],
    gist: row.gist, at: row.at, sessionId: row.session_id };
  if (overview) return { topic, links: [] };
  const links = d.prepare('SELECT * FROM topic_links WHERE topic_id = ? AND kind <> \'k20\' ORDER BY at').all(id) as
    { kind: 'l1' | 'l0'; target_id: string; label: string; at: number }[];
  const views: TopicLinkView[] = [];
  for (const l of links) {
    if (l.kind === 'l1') {
      const s = d.prepare('SELECT text, keywords, src_at FROM round_summaries WHERE id = ?').get(l.target_id) as
        | { text: string; keywords: string; src_at: number | null } | undefined;
      if (s) views.push({ kind: 'l1', label: l.label, id: l.target_id, at: s.src_at, text: s.text });
    } else {
      const m = getMessage(d, l.target_id);
      if (m) views.push({ kind: 'l0', label: l.label, id: l.target_id, at: m.at, role: m.role, text: m.content, ...messageAttribution(d, m) });
    }
  }
  return { topic, links: views };
}

export interface SumHit {
  id: string;
  sessionId: string;
  at: number; /* src_at：出处时间 */
  score: number;
  text: string;
  keywords: string[];
  sourceIds: string[];
}

/* L1 接进检索（GPT 审查后续）：召回除 messages 外也搜小摘要的 text+keywords，
   帮模型找回「换了说法」的旧话题；命中带 source_ids 可顺引用回原文。 */
export function searchSummaries(
  d: DatabaseSync,
  query: string,
  top = 3,
  opts: ArchiveFilters = {},
): SumHit[] {
  const qt = tokenize(query);
  const dated = opts.from !== undefined || opts.until !== undefined;
  if (!opts.targetIds && !qt.length && (!dated || query.trim())) return [];
  /* 只有整理成功的摘要进检索；pending/none/failed 都不可见。 */
  const docs = d.prepare(`SELECT r.*, coalesce(parent.id, r.session_id) AS search_session_id
    FROM round_summaries r LEFT JOIN sessions s ON s.id = r.session_id LEFT JOIN sessions parent ON parent.id = s.archive_parent
    WHERE r.status = 'done' AND coalesce(parent.searchable, s.searchable, 1) = 1
    AND (? IS NULL OR coalesce(parent.id, r.session_id) = ?)
    AND (? IS NULL OR coalesce(parent.counterpart, s.counterpart) = ? COLLATE NOCASE)
    AND coalesce(r.src_at, r.at) >= ? AND coalesce(r.src_at, r.at) < ?
    ${opts.targetIds ? 'AND r.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY coalesce(r.src_at, r.at) DESC, r.id`)
    .all(opts.sessionId ?? null, opts.sessionId ?? null, opts.counterpart ?? null, opts.counterpart ?? null,
      opts.from ?? 0, opts.until ?? Number.MAX_SAFE_INTEGER, ...(opts.targetIds ? [JSON.stringify(opts.targetIds)] : [])) as
    { id: string; at: number; src_at: number | null; text: string; keywords: string; source_ids: string; search_session_id: string }[];
  const offset = opts.offset ?? 0;
  const hit = (r: typeof docs[number], score: number): SumHit => ({
    id: r.id, sessionId: r.search_session_id, at: r.src_at ?? r.at, score, text: r.text,
    keywords: JSON.parse(r.keywords || '[]') as string[], sourceIds: JSON.parse(r.source_ids || '[]') as string[],
  });
  if (!qt.length) return docs.slice(offset, offset + top).map(row => hit(row, 0));
  const n = docs.length;
  if (!n) return [];
  const tfs: Map<string, number>[] = [];
  const lens: number[] = [];
  const dfs = new Map<string, number>();
  let total = 0;
  for (const row of docs) {
    const toks = tokenize(`${row.text} ${JSON.parse(row.keywords || '[]').join(' ')}`);
    const m = new Map<string, number>();
    for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1);
    const seen = new Set<string>();
    for (const t of toks) if (!seen.has(t)) { seen.add(t); dfs.set(t, (dfs.get(t) ?? 0) + 1) }
    tfs.push(m);
    lens.push(toks.length);
    total += toks.length;
  }
  const avg = total / n;
  const k1 = 1.5;
  const b = 0.75;
  const scored: SumHit[] = [];
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const t of qt) {
      const tfv = tfs[i].get(t);
      if (!tfv) continue;
      const df = dfs.get(t) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      s += idf * (tfv * (k1 + 1)) / (tfv + k1 * (1 - b + b * (lens[i] / (avg || 1))));
    }
    if (s > 0) scored.push(hit(docs[i], s));
  }
  return scored.sort((x, y) => y.score - x.score).slice(offset, offset + top);
}
