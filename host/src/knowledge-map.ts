/* 人类知识树（docs/gpt/human-knowledge-map-integration.md）：整树入库 + 导航 + 个人节点绑定。
   服务器在首次 browse_nodes 或 /api/node-bindings 时懒调用 ensureKnowledgeMap(db)
   （start() 不自动入库，e2e 主库因此保持基础词表 57 条）；部署也可手动跑 src/import-knowledge-map.ts。
   种子 docs/gpt/human-knowledge-map-seed.json（MIT，上游
   lishifu233/human-knowledge-map@2fee1b1；2,966 节点，深度 1–5，前三层 276；近 600 KB
   直接从文件读取，单一来源不另存副本，也不整表展开进提示）。 */
import type { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import basicClassificationSeed from './basic-classification-seed.json' with { type: 'json' };

const aliasesByNode = new Map(basicClassificationSeed.nodes.flatMap(node =>
  'aliases' in node && node.aliases?.length ? [[node.id, node.aliases] as const] : []));

const SEED_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'gpt', 'human-knowledge-map-seed.json');

/* 整树入库。规则：
   - 幂等：新库与老库（哪怕只有基础词表）都走这里；重复运行新增 0；
   - 相同完整路径已存在时优先沿用已有 ID（子节点映射到沿用 ID），不只按叶名合并；
   - 既有节点的路径/kind/挂接/证据/权重不动；
   - 老表补 name/en/depth 列，并为既有节点回填（name = 路径末段，depth = 路径段数）。
   返回本次新增的节点数。 */
export function ensureKnowledgeMapColumns(d: DatabaseSync): void {
  const columns = new Set(d.prepare('PRAGMA table_info(classic_nodes)').all().map(column => column.name));
  for (const [name, type] of [['name', 'TEXT'], ['en', 'TEXT'], ['depth', 'INTEGER']]) {
    if (!columns.has(name)) d.exec(`ALTER TABLE classic_nodes ADD COLUMN ${name} ${type}`);
  }
}

export function importHumanKnowledgeMap(d: DatabaseSync): number {
  ensureKnowledgeMapColumns(d);
  const seed = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as
    { nodes: { id: string; parentId: string | null; name: string; path: string; depth: number; en?: string }[] };
  /* 既有经典节点：path → id（沿用映射）；种子节点按顺序处理（先父后子），
     种子 ID 映射到目标 ID（路径命中 → 沿用 ID，否则用种子自带 ID）。 */
  const existing = new Map<string, string>();
  for (const r of d.prepare(`SELECT id, path FROM classic_nodes WHERE kind = 'classic'`).all() as { id: string; path: string }[]) existing.set(r.path, r.id);
  const target = new Map<string, string>();
  /* 沿用已有 ID 时（同路径冲突）：只在旧行 parent_id 为空时补种子的父引用（面包屑链不断），
     已有父引用、路径、挂接一律不动；新行正常插入。 */
  const ins = d.prepare(`INSERT INTO classic_nodes
    (id, path, kind, parent_id, name, en, depth, created_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id
    WHERE classic_nodes.parent_id IS NULL AND excluded.parent_id IS NOT NULL`);
  const now = Date.now();
  let added = 0;
  for (const n of seed.nodes) {
    const id = existing.get(n.path) ?? n.id;
    target.set(n.id, id);
    const parentId = n.parentId ? (target.get(n.parentId) ?? null) : null;
    added += Number(ins.run(id, n.path, 'classic', parentId, n.name, n.en ?? null, n.depth ?? null, now).changes);
  }
  /* 既有节点回填（此前 52 条基础词表、个人节点）：name = 路径末段，depth = 路径段数；en 留空。 */
  for (const r of d.prepare('SELECT id, path FROM classic_nodes WHERE depth IS NULL').all() as { id: string; path: string }[]) {
    const segs = r.path.split(' → ');
    d.prepare('UPDATE classic_nodes SET name = coalesce(name, ?), depth = ? WHERE id = ?').run(segs[segs.length - 1], segs.length, r.id);
  }
  return added;
}

/* 入库入口（幂等）：根节点 hkm/formal 已在库则跳过整树插入，否则整树入库；绑定表恒 ensured。
   服务器在首次 browse_nodes 时懒调用（e2e 主库因此保持 52 条基础词表，u 场景断言不变）；
   部署时也可手动跑 src/import-knowledge-map.ts。 */
export function ensureKnowledgeMap(d: DatabaseSync): number {
  const marked = d.prepare("SELECT 1 FROM classic_nodes WHERE id = 'hkm/formal' LIMIT 1").get();
  const added = marked ? 0 : importHumanKnowledgeMap(d);
  ensureNodeBindings(d);
  return added;
}

export function ensureNodeBindings(d: DatabaseSync): void {
  d.exec(`CREATE TABLE IF NOT EXISTS node_bindings (
    personal_id TEXT NOT NULL, classic_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (personal_id, classic_id))`);
}

/* ── 节点导航 ─────────────────────────────────────────────── */
export interface NodeRef { id: string; name: string; path: string; depth: number; parentId: string | null; en: string | null; kind: string }
const NODE_COLS = 'SELECT id, name, path, depth, parent_id, en, kind FROM classic_nodes';
type NodeRow = { id: string; name: string | null; path: string; depth: number | null; parent_id: string | null; en: string | null; kind: string };
function toNodeRef(r: NodeRow): NodeRef {
  const segs = r.path.split(' → ');
  return { id: r.id, name: r.name ?? segs[segs.length - 1], path: r.path, depth: r.depth ?? segs.length, parentId: r.parent_id, en: r.en, kind: r.kind };
}
/* 按节点 ID 或完整路径解析（经典/个人均可）；找不到返回 null。 */
export function resolveNode(d: DatabaseSync, ref: string): NodeRef | null {
  const row = d.prepare(`${NODE_COLS} WHERE id = ? OR path = ? LIMIT 1`).get(ref, ref) as NodeRow | undefined;
  return row ? toNodeRef(row) : null;
}
/* 展开一层：parent 为 null → 根方向；否则该节点的直接子节点 + 面包屑（根到父）。
   深层不整批进上下文，按父级逐级查询（规格要求）。kind 可限定只看某一棵树。 */
export function listChildNodes(d: DatabaseSync, parent: string | null, limit = 50, kind?: 'classic' | 'personal'): { parent: NodeRef | null; breadcrumb: NodeRef[]; nodes: NodeRef[] } {
  const p = parent ? resolveNode(d, parent) : null;
  if (parent && !p) throw new Error(`node not found: ${parent}`);
  const breadcrumb: NodeRef[] = [];
  let cur = p;
  while (cur?.parentId) {
    const up = resolveNode(d, cur.parentId);
    if (!up) break;
    breadcrumb.unshift(up);
    cur = up;
  }
  const kindArgs: (string | number)[] = kind ? [kind] : [];
  const rows = (p
    ? d.prepare(`${NODE_COLS} WHERE parent_id = ?${kind ? ' AND kind = ?' : ''} ORDER BY path LIMIT ?`).all(p.id, ...kindArgs, limit)
    : d.prepare(`${NODE_COLS} WHERE parent_id IS NULL${kind ? ' AND kind = ?' : ''} ORDER BY path LIMIT ?`).all(...kindArgs, limit)) as NodeRow[];
  return { parent: p, breadcrumb, nodes: rows.map(toNodeRef) };
}
/* 按名称/路径/英文名搜节点；给了 parent 时限定在该分支（含分支自身）；limit 1–100。
   新增分类「先选父级、逐级查找可复用节点」：parent + 关键词即分支内复用查找。 */
export function searchNodes(d: DatabaseSync, query: string, opts: { parent?: string; kind?: 'classic' | 'personal'; limit?: number } = {}): NodeRef[] {
  const q = query.trim();
  if (!q) return [];
  let sql = `${NODE_COLS} WHERE (name LIKE ? OR path LIKE ? OR en LIKE ?)`;
  const params: (string | number)[] = [`%${q}%`, `%${q}%`, `%${q}%`];
  if (opts.kind) { sql += ' AND kind = ?'; params.push(opts.kind); }
  if (opts.parent) {
    const p = resolveNode(d, opts.parent);
    if (!p) throw new Error(`node not found: ${opts.parent}`);
    sql += ' AND (path = ? OR path LIKE ? OR id = ? OR id LIKE ?)';
    params.push(p.path, `${p.path} → %`, p.id, `${p.id}/%`);
  }
  sql += ' ORDER BY depth, path LIMIT ?';
  params.push(Math.min(Math.max(opts.limit ?? 20, 1), 100));
  return (d.prepare(sql).all(...params) as NodeRow[]).map(toNodeRef);
}
/* 默认提示导航：只给与本回合文本相关的前三层节点（含祖先面包屑）；
   深层节点仅通过显式查询提供；
   没有命中时给根方向。返回 ≤cap 条。 */
export function relevantClassicNodes(d: DatabaseSync, texts: string[], cap = 60): NodeRef[] {
  const refs = (d.prepare(`${NODE_COLS} WHERE kind = 'classic'`).all() as NodeRow[]).map(toNodeRef);
  const text = texts.join('\n');
  const byId = new Map(refs.map(r => [r.id, r]));
  const hit = (r: NodeRef): boolean => (r.name.length >= 2 && text.includes(r.name)) ||
    (aliasesByNode.get(r.id)?.some(alias => text.includes(alias)) ?? false);
  const picked = new Map<string, NodeRef>();
  const addChain = (r: NodeRef): void => {
    let cur: NodeRef | undefined = r;
    while (cur && !picked.has(cur.id)) { picked.set(cur.id, cur); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
  };
  for (const r of refs) {
    if (r.depth <= 3 && hit(r)) addChain(r);
  }
  if (!picked.size) for (const r of refs) if (r.depth <= 1) picked.set(r.id, r);
  return [...picked.values()].sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path)).slice(0, cap);
}

/* ── 个人节点 ↔ 通用节点绑定 ─────────────────────────────── */
/* 个人树保持独立；绑定单独存表，不动 topic_labels 挂接与权重/证据；kind 校验（personal ↔ classic）。 */
export function bindPersonalNode(d: DatabaseSync, personalId: string, classicId: string): void {
  const p = resolveNode(d, personalId);
  const c = resolveNode(d, classicId);
  const shortTerm = !p && d.prepare("PRAGMA table_list('personal_terms')").get() &&
    d.prepare('SELECT 1 FROM personal_terms WHERE id = ?').get(personalId);
  const id = p?.kind === 'personal' ? p.id : shortTerm ? personalId : null;
  if (!id) throw new Error(`personal node not found: ${personalId}`);
  if (!c || c.kind !== 'classic') throw new Error(`classic node not found: ${classicId}`);
  d.prepare('INSERT OR IGNORE INTO node_bindings (personal_id, classic_id, created_at) VALUES (?,?,?)').run(id, c.id, Date.now());
}
export function unbindPersonalNode(d: DatabaseSync, personalId: string, classicId: string): boolean {
  return d.prepare('DELETE FROM node_bindings WHERE personal_id = ? AND classic_id = ?').run(personalId, classicId).changes > 0;
}
export function listPersonalNodeBindings(d: DatabaseSync, personalId: string): { classicId: string; path: string; name: string }[] {
  return d.prepare(`SELECT c.id AS classicId, c.path, coalesce(c.name, c.path) AS name
    FROM node_bindings b JOIN classic_nodes c ON c.id = b.classic_id
    WHERE b.personal_id = ? ORDER BY c.path`).all(personalId) as { classicId: string; path: string; name: string }[];
}
export function listNodeBoundPersonal(d: DatabaseSync, classicId: string): { personalId: string; path: string }[] {
  const shortTerms = d.prepare("PRAGMA table_list('personal_terms')").get()
    ? 'UNION ALL SELECT b.personal_id, t.name FROM node_bindings b JOIN personal_terms t ON t.id = b.personal_id WHERE b.classic_id = ?'
    : '';
  const ids = shortTerms ? [classicId, classicId] : [classicId];
  return d.prepare(`SELECT b.personal_id AS personalId, p.path
    FROM node_bindings b JOIN classic_nodes p ON p.id = b.personal_id WHERE b.classic_id = ?
    ${shortTerms} ORDER BY path`).all(...ids) as { personalId: string; path: string }[];
}
