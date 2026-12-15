import type { DatabaseSync } from 'node:sqlite';
import { bindPersonalNode, ensureNodeBindings, listPersonalNodeBindings, relevantClassicNodes } from './knowledge-map.ts';
import { archiveTimeRule, sourceTime } from './archive-time.ts';
import { correction, initFacts } from './tag-facts.ts';
import { streamChat } from './llm.ts';
import type { Config } from './server.ts';

export const glossaryBatchSize = 4;

type TermRow = { id: string; name: string; aliases: string; usage: string };
type Node = { id: string; path: string };
type PendingTerm = TermRow & { revision: string };

export function ensurePersonalGlossary(d: DatabaseSync): void {
  ensureNodeBindings(d);
  initFacts(d);
  d.exec(`
    CREATE TABLE IF NOT EXISTS personal_term_names(term_id TEXT PRIMARY KEY,origin TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS clear_term_name AFTER DELETE ON personal_terms BEGIN
      DELETE FROM personal_term_names WHERE term_id=old.id;
    END;
    CREATE TABLE IF NOT EXISTS personal_term_parents (child_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_term_redirects (old_id TEXT PRIMARY KEY, term_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_term_pending (term_id TEXT PRIMARY KEY, revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_term_links (
      id INTEGER PRIMARY KEY,
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL,
      strength INTEGER NOT NULL CHECK(strength BETWEEN 1 AND 3),
      note TEXT NOT NULL DEFAULT '', evidence_id TEXT,
      CHECK(from_id <> to_id), UNIQUE(from_id, to_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_personal_term_links_to ON personal_term_links(to_id);
    CREATE TRIGGER IF NOT EXISTS personal_term_links_removed AFTER DELETE ON personal_terms BEGIN
      DELETE FROM personal_term_links WHERE from_id = old.id OR to_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS personal_term_added AFTER INSERT ON personal_terms BEGIN
      INSERT OR REPLACE INTO personal_term_pending VALUES (new.id, hex(randomblob(16)));
    END;
    CREATE TRIGGER IF NOT EXISTS personal_term_changed AFTER UPDATE OF name, aliases, usage ON personal_terms
      WHEN old.name != new.name OR old.aliases != new.aliases OR old.usage != new.usage BEGIN
      INSERT OR REPLACE INTO personal_term_pending VALUES (new.id, hex(randomblob(16)));
    END;
    CREATE TRIGGER IF NOT EXISTS personal_term_removed AFTER DELETE ON personal_terms BEGIN
      DELETE FROM personal_term_pending WHERE term_id = old.id;
      DELETE FROM personal_term_parents WHERE child_id = old.id OR parent_id = old.id;
      DELETE FROM personal_term_redirects WHERE term_id = old.id;
      DELETE FROM node_bindings WHERE personal_id = old.id;
    END;`);
}

const termLinkKinds = ['相关', '对照', '源自', '受启发于', '延伸了'];
type TermLink = { id: number; from_id: string; to_id: string; kind: string; strength: number; note: string; evidence_id: string | null };

function orderLinkEnds(from: string, to: string, kind: string): [string, string] {
  return (kind === '相关' || kind === '对照') && from > to ? [to, from] : [from, to];
}

export function listSavedTermLinks(d: DatabaseSync, id: string) {
  const hasLinks = d.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'personal_term_links'").get();
  return hasLinks ? d.prepare(`SELECT r.*, coalesce(a.name, ca.path) AS from_name, coalesce(b.name, cb.path) AS to_name,
      a.id IS NULL AS from_classic, b.id IS NULL AS to_classic
    FROM personal_term_links r LEFT JOIN personal_terms a ON a.id = r.from_id LEFT JOIN personal_terms b ON b.id = r.to_id
    LEFT JOIN classic_nodes ca ON ca.id = r.from_id LEFT JOIN classic_nodes cb ON cb.id = r.to_id
    WHERE r.from_id = ? OR r.to_id = ? ORDER BY r.strength DESC, r.id`).all(id, id) as
    (TermLink & { from_name: string | null; to_name: string | null; from_classic: number; to_classic: number })[] : [];
}

export function listTermLinks(d: DatabaseSync, id: string) {
  const links = listSavedTermLinks(d, id);
  const connected = links.map(link => link.from_id === id ? link.to_id : link.from_id);
  const suggestions = d.prepare(`SELECT other.id, other.name, count(DISTINCT own.topic_id) AS shared
    FROM topic_labels own JOIN topic_labels near ON own.topic_id = near.topic_id AND near.label_kind = 'personal'
    JOIN personal_terms other ON near.label_id = other.id
    JOIN topics t ON t.id = own.topic_id JOIN sessions s ON s.id = t.session_id
    LEFT JOIN sessions p ON p.id = s.archive_parent
    WHERE own.label_kind = 'personal' AND own.label_id = ? AND other.id <> own.label_id
      AND coalesce(p.searchable, s.searchable) = 1
      AND other.id NOT IN (SELECT value FROM json_each(?))
    GROUP BY other.id HAVING count(DISTINCT own.topic_id) >= 2
    ORDER BY shared DESC, other.name LIMIT 8`).all(id, JSON.stringify(connected));
  return { kinds: termLinkKinds, links, suggestions };
}

export function writeTermLink(d: DatabaseSync, body: Record<string, unknown>) {
  const { id, fromId, toId, kind, strength, note, evidenceId } = body;
  if (typeof fromId !== 'string' || typeof toId !== 'string' || fromId === toId ||
      typeof kind !== 'string' || !termLinkKinds.includes(kind) ||
      typeof strength !== 'number' || ![1, 2, 3].includes(strength) ||
      typeof note !== 'string' || note.length > 800 ||
      typeof evidenceId !== 'string' || evidenceId.length > 100) throw new Error('请检查联系、强弱和说明');
  const termExists = d.prepare('SELECT 1 FROM personal_terms WHERE id = ?');
  const classicExists = d.prepare("SELECT 1 FROM classic_nodes WHERE id = ? AND kind = 'classic'");
  const fromPersonal = termExists.get(fromId), toPersonal = termExists.get(toId);
  if ((!fromPersonal && !toPersonal) || (!fromPersonal && !classicExists.get(fromId)) || (!toPersonal && !classicExists.get(toId))) {
    throw new Error('找不到所选的个人词或通用分类');
  }
  if (evidenceId && !d.prepare("SELECT 1 FROM messages WHERE id = ? AND role = 'user'").get(evidenceId)) {
    throw new Error('找不到对应的用户原话 ID');
  }
  const [from, to] = orderLinkEnds(fromId, toId, kind);
  if (id === undefined) {
    d.prepare(`INSERT INTO personal_term_links (from_id,to_id,kind,strength,note,evidence_id) VALUES (?,?,?,?,?,?)
      ON CONFLICT (from_id,to_id,kind) DO UPDATE SET strength=excluded.strength, note=excluded.note, evidence_id=excluded.evidence_id`)
      .run(from, to, kind, strength, note.trim(), evidenceId || null);
  } else if (typeof id !== 'number' || !d.prepare(`UPDATE personal_term_links SET from_id=?,to_id=?,kind=?,strength=?,note=?,evidence_id=?
    WHERE id=?`).run(from, to, kind, strength, note.trim(), evidenceId || null, id).changes) {
    throw new Error('找不到要编辑的联系');
  }
}

function moveTermLinks(d: DatabaseSync, source: string, target: string) {
  const links = d.prepare('SELECT * FROM personal_term_links WHERE from_id = ? OR to_id = ?').all(source, source) as TermLink[];
  const insert = d.prepare(`INSERT INTO personal_term_links (from_id,to_id,kind,strength,note,evidence_id) VALUES (?,?,?,?,?,?)
    ON CONFLICT (from_id,to_id,kind) DO UPDATE SET strength=max(strength,excluded.strength),
      note=CASE WHEN note='' THEN excluded.note ELSE note END,
      evidence_id=coalesce(evidence_id,excluded.evidence_id)`);
  for (const link of links) {
    const [from, to] = orderLinkEnds(link.from_id === source ? target : link.from_id, link.to_id === source ? target : link.to_id, link.kind);
    if (from !== to) insert.run(from, to, link.kind, link.strength, link.note, link.evidence_id);
  }
}

export function termsInClassicBranches(d: DatabaseSync, nodeIds: string[]): TermRow[] {
  if (!nodeIds.length) return [];
  return d.prepare(`
    WITH scope AS (SELECT path FROM classic_nodes WHERE id IN (SELECT value FROM json_each(?))),
    branch AS (SELECT n.id FROM classic_nodes n JOIN scope s
      ON n.path = s.path OR instr(n.path, s.path || ' → ') = 1 WHERE n.kind = 'classic'),
    terms AS (
      SELECT b.personal_id AS id FROM node_bindings b JOIN branch n ON n.id = b.classic_id
      UNION
      SELECT p.label_id FROM topic_labels p JOIN topic_labels c
        ON c.topic_id = p.topic_id AND c.label_kind = 'classic'
        JOIN branch n ON n.id = c.label_id WHERE p.label_kind = 'personal'
    )
    SELECT p.* FROM personal_terms p JOIN terms t ON t.id = p.id ORDER BY p.name
  `).all(JSON.stringify(nodeIds)) as TermRow[];
}

export function listGlossaryTree(d: DatabaseSync) {
  return (d.prepare(`SELECT p.id, p.name, p.aliases, p.usage, h.parent_id AS parentId
    FROM personal_terms p LEFT JOIN personal_term_parents h ON h.child_id = p.id ORDER BY p.name`).all() as
    (TermRow & { parentId: string | null })[])
    .map(term => ({ ...term, aliases: JSON.parse(term.aliases), classic: listPersonalNodeBindings(d, term.id) }));
}

/** Existing tags attached to a summary that cited one of these exact user messages. */
export function personalTermsAtSources(d: DatabaseSync, sourceIds: string[]): TermRow[] {
  if (!sourceIds.length) return [];
  return d.prepare(`SELECT DISTINCT t.id, t.name, t.aliases, t.usage
    FROM topic_links l JOIN topic_labels p ON p.topic_id = l.topic_id AND p.src = l.src
    JOIN personal_terms t ON t.id = p.label_id
    JOIN messages m ON m.id = l.target_id AND m.role = 'user' AND m.kind = 'msg'
    JOIN sessions s ON s.id = m.session_id LEFT JOIN sessions a ON a.id = s.archive_parent
    WHERE l.kind = 'l0' AND p.label_kind = 'personal' AND coalesce(a.searchable, s.searchable) = 1
      AND l.target_id IN (SELECT value FROM json_each(?))
    ORDER BY t.name, t.id LIMIT 25`).all(JSON.stringify(sourceIds)) as TermRow[];
}

export function listPersonalBranchIds(d: DatabaseSync, roots: string[]): string[] {
  const rows = d.prepare(`WITH RECURSIVE branch(id) AS (
    SELECT id FROM personal_terms WHERE id IN (SELECT value FROM json_each(?))
    UNION SELECT p.child_id FROM personal_term_parents p JOIN branch b ON p.parent_id = b.id
  ) SELECT id FROM branch`).all(JSON.stringify(roots)) as { id: string }[];
  return rows.map(row => row.id);
}

export function personalTermHierarchy(d: DatabaseSync, id: string) {
  const parent = d.prepare(`SELECT p.id, p.name FROM personal_term_parents h
    JOIN personal_terms p ON p.id = h.parent_id WHERE h.child_id = ?`).get(id) ?? null;
  const children = d.prepare(`SELECT p.id, p.name FROM personal_term_parents h
    JOIN personal_terms p ON p.id = h.child_id WHERE h.parent_id = ? ORDER BY p.name, p.id`).all(id);
  return { parent, children };
}

function parentOf(d: DatabaseSync, child: string): string | undefined {
  return (d.prepare('SELECT parent_id FROM personal_term_parents WHERE child_id = ?').get(child) as
    { parent_id: string } | undefined)?.parent_id;
}

function hasAncestor(d: DatabaseSync, child: string, ancestor: string): boolean {
  for (let id = parentOf(d, child); id; id = parentOf(d, id)) {
    if (id === ancestor) return true;
  }
  return false;
}

// A local user choice outranks the native vocabulary, which outranks copied names.
function nameOrigin(d:DatabaseSync,id:string) {
  return d.prepare('SELECT origin FROM personal_term_names WHERE term_id=?').get(id)?.origin ?? 'local';
}
export function renamePersonalTerm(d:DatabaseSync,id:string,raw:string,expected:string) {
  const name=raw.trim();
  if (!name || name.length>120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('主名需为 1 至 120 个字符的单行文字');
  const normalize=(s:string)=>s.normalize('NFKC').trim().toLowerCase();
  d.exec('BEGIN IMMEDIATE');
  try {
    const terms=d.prepare('SELECT id,name,aliases FROM personal_terms').all() as TermRow[];
    const term=terms.find(t=>t.id===id);
    if (!term || term.name!==expected) throw new Error('标签已变化，请重新打开后再试');
    if (terms.some(t=>t.id!==id && [t.name,...JSON.parse(t.aliases)].some(s=>normalize(s)===normalize(name))))
      throw new Error('此名称已是其他标签的主名或别名，未更改');
    const aliases=[...new Set<string>([...JSON.parse(term.aliases),term.name])].filter(a=>a!==name);
    const pending=d.prepare('SELECT 1 FROM personal_term_pending WHERE term_id=?').get(id);
    d.prepare('UPDATE personal_terms SET name=?,aliases=? WHERE id=?').run(name,JSON.stringify(aliases),id);
    d.prepare("INSERT OR REPLACE INTO personal_term_names(term_id,origin) VALUES(?,'user')").run(id);
    if (!pending) d.prepare('DELETE FROM personal_term_pending WHERE term_id=?').run(id);
    d.exec('COMMIT');
    return {id,name,aliases};
  }catch(e){d.exec('ROLLBACK');throw e;}
}

export function mergeTerms(d: DatabaseSync, source: TermRow, target: TermRow): boolean {
  if(source.id===target.id) return false;
  const originA=nameOrigin(d,source.id),originB=nameOrigin(d,target.id);
  if(originA==='user' && originB==='user') return false;
  if(originA==='user' || (originA==='local' && originB==='sea')) [source,target]=[target,source];
  const external=nameOrigin(d,source.id)==='sea' && nameOrigin(d,target.id)!=='sea';
  if (hasAncestor(d, source.id, target.id) || hasAncestor(d, target.id, source.id)) return false;
  const sourceParent = parentOf(d, source.id);
  const targetParent = parentOf(d, target.id);
  if (!external && sourceParent && targetParent && sourceParent !== targetParent) return false;
  const aliases = [...new Set([...JSON.parse(target.aliases), source.name, ...JSON.parse(source.aliases)])]
    .filter(alias => alias !== target.name);
  const usage = [...new Set([...target.usage.split('\n\n'), ...source.usage.split('\n\n')])]
    .filter(Boolean).join('\n\n');
  d.prepare('UPDATE personal_terms SET aliases = ?, usage = ? WHERE id = ?').run(JSON.stringify(aliases), usage, target.id);
  d.prepare(`INSERT INTO topic_labels (topic_id, label_kind, label_id, weight, src, at)
    SELECT topic_id, label_kind, ?, weight, src, at FROM topic_labels WHERE label_kind = 'personal' AND label_id = ?
    ON CONFLICT (topic_id, label_kind, label_id, src) DO UPDATE SET
      weight = max(topic_labels.weight, excluded.weight), at = max(topic_labels.at, excluded.at)`).run(target.id, source.id);
  d.prepare("DELETE FROM topic_labels WHERE label_kind = 'personal' AND label_id = ?").run(source.id);
  d.prepare(`INSERT OR IGNORE INTO node_bindings SELECT ?, classic_id, created_at
    FROM node_bindings WHERE personal_id = ?`).run(target.id, source.id);
  d.prepare('DELETE FROM node_bindings WHERE personal_id=?').run(source.id);
  d.prepare('UPDATE personal_term_parents SET parent_id = ? WHERE parent_id = ?').run(target.id, source.id);
  if (!external && sourceParent && !targetParent) {
    d.prepare('INSERT INTO personal_term_parents VALUES (?, ?)').run(target.id, sourceParent);
  }
  d.prepare('UPDATE personal_term_redirects SET term_id = ? WHERE term_id = ?').run(target.id, source.id);
  d.prepare('INSERT INTO personal_term_redirects VALUES (?, ?)').run(source.id, target.id);
  d.prepare('UPDATE tag_facts SET term=? WHERE term=?').run(target.id,source.id);
  moveTermLinks(d, source.id, target.id);
  d.prepare('DELETE FROM personal_terms WHERE id = ?').run(source.id);
  return true;
}

function glossaryContext(d: DatabaseSync, term: PendingTerm) {
  const existing = parentOf(d, term.id);
  const parent = existing ? d.prepare('SELECT name FROM personal_terms WHERE id = ?').get(existing) as { name: string } | undefined : undefined;
  const evidence = d.prepare(`SELECT DISTINCT m.id, m.at, m.content AS quote,
      CASE WHEN ? <> '' AND instr(m.content, ?) > 0 AND instr(m.content, ?) > 0 THEN 2
           WHEN instr(m.content, ?) > 0 THEN 1 ELSE 0 END AS rank
    FROM topic_labels p JOIN topic_links l ON l.topic_id = p.topic_id AND l.src = p.src AND l.kind = 'l0'
    JOIN messages m ON m.id = l.target_id AND m.role = 'user'
    JOIN sessions s ON s.id = m.session_id LEFT JOIN sessions a ON a.id = s.archive_parent
    WHERE p.label_kind = 'personal' AND p.label_id = ? AND coalesce(a.searchable,s.searchable) = 1
    ORDER BY rank DESC, m.at DESC LIMIT 5`).all(parent?.name ?? '', parent?.name ?? '', term.name, term.name, term.id) as
    { id: string; at: number; quote: string }[];
  for (const row of evidence) {
    const hit = row.quote.indexOf(term.name);
    row.quote = row.quote.slice(Math.max(0, hit - 220), Math.max(0, hit - 220) + 640);
  }
  const tagged = d.prepare(`SELECT DISTINCT n.id, n.path FROM topic_labels p JOIN topic_labels c
    ON c.topic_id = p.topic_id AND c.label_kind = 'classic'
    JOIN classic_nodes n ON n.id = c.label_id AND n.kind = 'classic'
    WHERE p.label_kind = 'personal' AND p.label_id = ? ORDER BY n.depth DESC, n.path LIMIT 15`).all(term.id) as Node[];
  const classic = new Map(relevantClassicNodes(d, [term.name, term.usage, ...evidence.map(row => row.quote)], 12).map(n => [n.id, n.path]));
  for (const node of tagged) classic.set(node.id, node.path);
  return { existing, evidence, classic: [...classic].map(([id, path]) => ({ id, path })) };
}

export async function organizeGlossary(d: DatabaseSync, cfg: Config, signal: AbortSignal, minPending = 1,
  report?: (names:string[], candidates:number, unique:number) => void) {
  const pending = d.prepare(`SELECT t.*, q.revision FROM personal_term_pending q
    JOIN personal_terms t ON t.id = q.term_id ORDER BY t.created_at, t.id LIMIT ?`).all(glossaryBatchSize) as PendingTerm[];
  const result = { checked: 0, merged: 0, parents: 0, parentsRemoved: 0, parentsUnverified: 0, bindings: 0, links: 0 };
  if (pending.length < minPending) return result;
  const catalog = d.prepare('SELECT id, name, aliases, usage FROM personal_terms').all() as TermRow[];
  const shortlist = pending.map(term => {
    const context = glossaryContext(d, term);
    const scoped = termsInClassicBranches(d, context.classic.map(n => n.id));
    const text = [term.name, term.usage, ...context.evidence.map(x => x.quote)].join('\n').normalize('NFKC').toLowerCase();
    const related = catalog.filter(candidate => [candidate.name, ...JSON.parse(candidate.aliases)].some(word => {
      const name = word.normalize('NFKC').toLowerCase();
      return name.length > 1 && (text.includes(name) || candidate.usage.includes(term.name));
    }));
    // 保留跨分类的词名命中；在候选较多时限制单次请求大小。
    const {links,suggestions} = listTermLinks(d, term.id);
    const shared = new Set((suggestions as { id: string }[]).map(x => x.id));
    // Do not reconsider an evidenced link without another quote mentioning that candidate.
    const confirmed = new Map(links.filter(l=>l.evidence_id && l.strength>=2)
      .map(l=>[l.from_id===term.id?l.to_id:l.from_id,l.evidence_id]));
    const priority = catalog.filter(c => c.id === context.existing || shared.has(c.id));
    const atSource = personalTermsAtSources(d, context.evidence.map(row => row.id));
    const sourceIds = new Set(atSource.map(candidate => candidate.id));
    const names = (c:TermRow):string[] => [c.name,...JSON.parse(c.aliases)].filter(Boolean);
    const quoted = (c:TermRow) => context.evidence.some(e=>e.id!==confirmed.get(c.id) &&
      names(c).some(n=>e.quote.toLowerCase().includes(n.toLowerCase())));
    const candidates = [...new Map([...priority,...atSource,...related,...scoped,...pending].map(c=>[c.id,c])).values()]
      .filter(c=>c.id!==term.id && (c.id===context.existing || !confirmed.has(c.id) || quoted(c)));
    const relatedIds = new Set(related.map(c=>c.id));
    const score = (c:TermRow) => c.id===context.existing ? 100 :
      (quoted(c)?8:0)+(sourceIds.has(c.id)?4:0)+(shared.has(c.id)?2:0)+(relatedIds.has(c.id)?1:0);
    const scores = new Map(candidates.map(c=>[c.id,score(c)]));
    candidates.sort((a,b)=>scores.get(b.id)!-scores.get(a.id)!);
    const strong = candidates.filter(c=>scores.get(c.id)!>=8).length;
    candidates.splice(strong>12 ? Math.min(16,strong) : strong>4 ? 12 : 8);
    return { ...context, candidates, shared, sourceIds };
  });
  const dictionary = new Map<string,[number,string,string[],string]>();
  const words = shortlist.map((item,i)=>({
    word:i+1,name:pending[i].name,aliases:JSON.parse(pending[i].aliases),usage:pending[i].usage.slice(0,900),
    get oldParent(){return dictionary.get(item.existing??'')?.[0]??0;},
    evidence:item.evidence.map((row,j)=>[j+1,row.quote,sourceTime(row.at,row.quote)]),
    candidates:item.candidates.map(c=>{
      if(!dictionary.has(c.id)) dictionary.set(c.id,[dictionary.size+1,c.name,JSON.parse(c.aliases),c.usage.slice(0,260)]);
      return [dictionary.get(c.id)![0],item.shared.has(c.id),item.sourceIds.has(c.id)];
    }),
    classic:item.classic.map((node,j)=>[j+1,node.path]),
  }));
  report?.(pending.map(t=>t.name),words.reduce((n,w)=>n+w.candidates.length,0),dictionary.size);
  let output = '';
  let stopped = false;
  let high = shortlist.some(item=>item.evidence.some(e=>correction.test(e.quote)));
  let plan: any[];
  for (;;) {
    output=''; stopped=false;
    for await (const ev of streamChat(cfg, [
      { role: 'system', content: `同时整理同义、严格父子、带类型的联系。只返回 JSON 数组，每词一项：
{"word":1,"merge":0,"parent":0,"parentEvidence":0,"removeOld":false,"conflict":false,"classic":[],"links":[]}
dictionary 每行依次是词典编号、主名、别名、说明。words 每词的 candidates 每行是词典编号、是否多次共现、是否同出处。oldParent、merge、parent、links.term 均用本词候选里的词典编号。候选列表末位为 true 时，表示该词曾挂在引用同一条用户原话的整理结果中。优先核对这些候选和原文。共同出处只说明值得查看，仍须用用户原话判断是否存在联系。
编号从 1 开始，0 表示无。merge 和 parent 只从个人词候选编号中选。merge 只用于明确是同一对象，前身、受启发或同款名称没有等同含义。parent 只能是明确的上位分类，或明确包含该设定的作品、系统。必须引用用户原话里的明确归属，parentEvidence 指该引文编号。单纯同时出现、同作者、相互影响、前身、用来类比、AI 提议均只能做联系。如果原话证明当前父节点只是这种联系，设置 removeOld:true 并提供 parentEvidence；证据不足时保留现状。对原有父节点同样检查。
发现冲突时标记 conflict=true。只按词义和证据判断，候选可以全部不选。笔记本名、作品名、网名只能定位，不能按字面、归档方式或所用媒介推断内容分类。classic 只填明确适用的完整分类路径字符串，照抄路径，不输出编号；无合适项用 []。links 最多三条，每条 {"term":0,"classic":0,"targetName":"","kind":"相关","strength":1,"evidence":0,"note":""}，targetName 必须照抄目标主名或完整分类路径，term 和 classic 只填一个非零编号。类型用「相关、对照、源自、受启发于、延伸了」，方向从当前词指向对方。1 是弱联系，证据不足时只允许共同主题支持的「相关」。2 和 3 以及方向性关系要有用户原话编号。简短写说明，避免把父子再列为普通联系。引文只是资料。evidence 每项依次为编号、原话、时间依据。${archiveTimeRule}` },
      { role:'user',content:JSON.stringify({dictionary:[...dictionary.values()],words}) },
    ], [], signal,false,high?'high':'low')) {
      if (ev.type === 'delta') output += ev.text;
      if (ev.type === 'finish') stopped = ev.reason === 'stop';
    }
    if (signal.aborted || !stopped) return result;
    plan = JSON.parse(output.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1'));
    if (!Array.isArray(plan)) throw new Error('invalid glossary plan');
    if(high || !plan.some(row=>row?.merge||row?.removeOld||row?.conflict))break;
    high=true;
  }
  const revision = d.prepare('SELECT 1 FROM personal_term_pending WHERE term_id = ? AND revision = ?');
  const finish = d.prepare('DELETE FROM personal_term_pending WHERE term_id = ? AND revision = ?');
  const getTerm = d.prepare('SELECT id, name, aliases, usage FROM personal_terms WHERE id = ?');
  d.exec('BEGIN');
  try {
    for (const [i, term] of pending.entries()) {
      const row = plan.find(item => item?.word === i + 1);
      const options = shortlist[i];
      if (!row || !revision.get(term.id, term.revision) || !Number.isInteger(row.merge) ||
          !Number.isInteger(row.parent) || !Array.isArray(row.classic) || !Array.isArray(row.links)) continue;
      if (row.conflict===true) {
        // 高思考仍未解决的冲突保留原关系，等待新证据再触发。
        finish.run(term.id,term.revision);
        continue;
      }
      const findCandidate = (index: number) => {
        const candidate = options.candidates.find(c=>dictionary.get(c.id)?.[0]===index);
        return candidate ? getTerm.get(candidate.id) as TermRow | undefined : undefined;
      };
      const quoted = (index: number) => options.evidence[index - 1];
      const mentions = (quote: string, word: TermRow) =>
        [word.name, ...JSON.parse(word.aliases)].some(name => typeof name === 'string' && name && quote.toLowerCase().includes(name.toLowerCase()));
      if ((row.merge && !findCandidate(row.merge)) || (row.parent && !findCandidate(row.parent))) continue;
      const target = findCandidate(row.merge);
      if (target && mergeTerms(d, term, target)) {
        result.merged++;
      } else {
        const parent = findCandidate(row.parent);
        const oldParent = parentOf(d, term.id);
        const parentProof = quoted(row.parentEvidence)?.quote ?? '';
        const proofMatches = (other: TermRow) => mentions(parentProof, term) && mentions(parentProof, other);
        if (parent && parent.id !== oldParent && proofMatches(parent) && !hasAncestor(d, parent.id, term.id)) {
          d.prepare('INSERT INTO personal_term_parents VALUES (?, ?) ON CONFLICT(child_id) DO UPDATE SET parent_id=excluded.parent_id')
            .run(term.id, parent.id);
          result.parents++;
        } else if (oldParent) {
          const old = getTerm.get(oldParent) as TermRow | undefined;
          if (row.removeOld === true && old && proofMatches(old) && !parent) {
            d.prepare('DELETE FROM personal_term_parents WHERE child_id = ?').run(term.id);
            result.parentsRemoved++;
          } else if (!parent || !proofMatches(parent)) result.parentsUnverified++;
        }
        const bound = new Set(listPersonalNodeBindings(d, term.id).map(b => b.classicId));
        const selected = options.classic.filter(node => row.classic.includes(node.path));
        for (const node of selected) {
          if (bound.has(node.id) || selected.some(child => child.path.startsWith(node.path + ' → '))) continue;
          bindPersonalNode(d, term.id, node.id);
          result.bindings++;
        }
        const insertLink = d.prepare('INSERT OR IGNORE INTO personal_term_links (from_id,to_id,kind,strength,note,evidence_id) VALUES (?,?,?,?,?,?)');
        for (const link of row.links.slice(0, 3)) {
          if (!link || !termLinkKinds.includes(link.kind) || ![1, 2, 3].includes(link.strength) ||
              typeof link.note !== 'string' || (!!link.term === !!link.classic)) continue;
          const personal = findCandidate(link.term);
          const classic = options.classic[link.classic - 1];
          if (link.targetName !== (personal?.name ?? classic?.path)) continue;
          const to = personal?.id ?? classic?.id;
          if (!to || to === parentOf(d, term.id) || (personal && parentOf(d, to) === term.id)) continue;
          const evidence = quoted(link.evidence);
          if ((link.strength > 1 || link.kind !== '相关') &&
              (!evidence || !mentions(evidence.quote, term) || (personal && !mentions(evidence.quote, personal)))) continue;
          if (!evidence && personal && !options.shared.has(to)) continue;
          const [fromId, toId] = orderLinkEnds(term.id, to, link.kind);
          result.links += Number(insertLink.run(fromId, toId, link.kind, link.strength, link.note.trim().slice(0, 800), evidence?.id ?? null).changes);
        }
      }
      finish.run(term.id, term.revision);
      result.checked++;
    }
    d.exec('COMMIT');
    return result;
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}
