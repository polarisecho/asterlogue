/* 人类知识树整树入库的隔离验证（docs/gpt/human-knowledge-map-integration.md，种子 docs/gpt/human-knowledge-map-seed.json，
   上游 https://github.com/lishifu233/human-knowledge-map，MIT）。跑法：host 目录 npm test（e2e 之后自动串跑）。
   全程用独立库 data/km-test.db：不打开 e2e-test.db，不碰正式档案库。
   w1) 整树入库幂等 + 绑定表；w2) 相同完整路径沿用已有 ID（x-math 例），子节点映射、父引用回填、面包屑链不断；
   w3) 既有挂接与权重原样保留；w4) name/depth 回填；w5) 根方向 + 深层按父级逐级查询；
   w6) 分支内复用查找（先选父级再搜，找不到才另列新节点）；w7) 默认提示只带相关前三层，无关文本回根；
   w8) 个人节点多对多绑定：独立存表、kind 校验、不动 topic_labels 挂接与权重。 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { seedClassicTree } from '../src/db.ts';
import { execTool } from '../src/server.ts';
import { bindPersonalNode, ensureKnowledgeMap, importHumanKnowledgeMap, listChildNodes, listNodeBoundPersonal, listPersonalNodeBindings, relevantClassicNodes, searchNodes, unbindPersonalNode } from '../src/knowledge-map.ts';

let ok = true;
function check(name: string, cond: boolean): void {
  if (!cond) ok = false;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
}

const kmFile = join(process.cwd(), 'data', 'km-test.db');
rmSync(kmFile, { force: true });
rmSync(kmFile + '-wal', { force: true });
rmSync(kmFile + '-shm', { force: true });
const km = new DatabaseSync(kmFile);
/* 基础词表库形态：classic_nodes 尚无 name/en/depth 列；预置一个与种子同完整路径的节点与一条挂接。 */
km.exec('CREATE TABLE classic_nodes (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT \'classic\', parent_id TEXT, created_at INTEGER NOT NULL)');
km.exec(`CREATE TABLE topic_labels (topic_id TEXT NOT NULL, label_kind TEXT NOT NULL, label_id TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, label_kind, label_id, src))`);
km.exec("INSERT INTO classic_nodes (id, path, created_at) VALUES ('x-math', '形式科学 → 数学', 1)");
km.exec("INSERT INTO topic_labels VALUES ('t-km', 'classic', 'x-math', 3, 's-km', 1)");
seedClassicTree(km); /* 基础词表 57 条入库（x-math 不在其中，总数 58） */

/* ── w1) 整树入库幂等 ── */
const wAdded1 = ensureKnowledgeMap(km);
const wCount1 = (km.prepare('SELECT COUNT(*) AS n FROM classic_nodes').get() as { n: number }).n;
const wAdded2 = ensureKnowledgeMap(km); /* 树已在库：标记命中，不再插入 */
const wAdded3 = importHumanKnowledgeMap(km); /* 直接重跑导入：同路径/同 ID 碰撞全部沿用，新增 0 */
const wCount2 = (km.prepare('SELECT COUNT(*) AS n FROM classic_nodes').get() as { n: number }).n;
check('w1 整树入库：种子节点全部到位（≥2900），重复入库新增 0、节点数不变',
  wAdded1 >= 2900 && wAdded1 <= 2966 && wAdded2 === 0 && wAdded3 === 0 && wCount1 === wCount2 && wCount2 >= 3000);

/* ── w2) 相同完整路径沿用已有 ID ── */
const wMathRow = km.prepare("SELECT id, parent_id, name, depth FROM classic_nodes WHERE path = '形式科学 → 数学'").get() as
  { id: string; parent_id: string | null; name: string | null; depth: number | null } | undefined;
const wChildRow = km.prepare("SELECT parent_id FROM classic_nodes WHERE id = 'hkm/math_arith'").get() as { parent_id: string | null } | undefined;
const wElemView = listChildNodes(km, 'hkm/math_arith_elem'); /* 初等数论：面包屑应经沿用的 x-math 连到根 */
check('w2 路径沿用：形式科学 → 数学 仍是 x-math，子节点映射到它，父引用与 name/depth 回填，面包屑链不断',
  !!wMathRow && wMathRow.id === 'x-math' && wMathRow.parent_id === 'hkm/formal' && wMathRow.name === '数学' && wMathRow.depth === 2 &&
  km.prepare("SELECT id FROM classic_nodes WHERE id = 'hkm/math'").get() === undefined &&
  wChildRow?.parent_id === 'x-math' &&
  wElemView.breadcrumb.map(n => n.id).join(',') === 'hkm/formal,x-math,hkm/math_arith');

/* ── w3) 既有挂接与权重原样保留 ── */
const wKept = km.prepare("SELECT label_kind, label_id, weight, src FROM topic_labels WHERE topic_id = 't-km'").get() as
  { label_kind: string; label_id: string; weight: number; src: string } | undefined;
check('w3 既有挂接原样：t-km 仍挂 x-math，权重 3、来源 s-km',
  !!wKept && wKept.label_kind === 'classic' && wKept.label_id === 'x-math' && wKept.weight === 3 && wKept.src === 's-km');

/* ── w4) 基础词表节点回填 name/depth ── */
const wPi = km.prepare("SELECT name, depth FROM classic_nodes WHERE id = 'philosophy/personal-identity'").get() as
  { name: string | null; depth: number | null } | undefined;
check('w4 回填：人格同一性 name/depth 补上，路径与 kind 不动',
  !!wPi && wPi.name === '人格同一性' && wPi.depth === 2);

/* ── w5) 前三层可见：根方向 + 深层按父级逐级查询 ── */
const wRoots = listChildNodes(km, null, 50, 'classic');
const wMathKids = listChildNodes(km, 'x-math', 50, 'classic');
const wL5 = listChildNodes(km, 'hkm/math_arith_elem'); /* 初等数论下的第 5 层 */
check('w5 导航：根方向含形式科学/哲学，数学子节点经沿用 ID 可达，第 5 层按父级可查且面包屑完整',
  wRoots.nodes.some(n => n.path === '形式科学') && wRoots.nodes.some(n => n.path === '哲学') &&
  wRoots.nodes.every(n => n.depth === 1) &&
  wMathKids.nodes.some(n => n.id === 'hkm/math_arith' && n.depth === 3) &&
  wMathKids.breadcrumb.map(n => n.id).join(',') === 'hkm/formal' &&
  wL5.nodes.some(n => n.id === 'hkm/math_arith_elem_l5_1') &&
  wL5.breadcrumb.map(n => n.id).join(',') === 'hkm/formal,x-math,hkm/math_arith');

/* ── w6) 分支内复用查找：新增分类前先选父级逐级搜 ── */
const wReuse = searchNodes(km, '数论', { parent: '形式科学', kind: 'classic' });
const wDeepReuse = searchNodes(km, '整除理论', { parent: 'x-math', kind: 'classic' });
const wMiss = searchNodes(km, 'zzz 不存在的词', { kind: 'classic' });
check('w6 复用查找：分支内命中可复用节点（含深层），无命中返回空（此时才另列新节点建议）',
  wReuse.length > 0 && wReuse.every(n => n.path === '形式科学' || n.path.startsWith('形式科学 → ')) &&
  wDeepReuse.some(n => n.id === 'hkm/math_arith_elem_l5_0') &&
  wMiss.length === 0);

/* ── w7) 默认提示只带相关前三层，深层按父级查询 ── */
const wNav = relevantClassicNodes(km, ['今天聊了算术与数论、数学和素数定理的思路']);
const wNavIds = new Set(wNav.map(n => n.id));
const wPlain = relevantClassicNodes(km, ['今天天气不错，随便聊聊']);
const wCapped = relevantClassicNodes(km, ['素数定理 圆法 筛法 椭圆曲线 模形式 连分数 原根'], 3);
check('w7 相关导航：浅层节点带祖先链，命中的深层节点也不进；无关文本回根方向；cap 生效',
  wNav.every(n => n.depth <= 3) && !wNavIds.has('hkm/math_arith_anal_l5_1') && wNavIds.has('hkm/math_arith') &&
  wNavIds.has('x-math') && wNavIds.has('hkm/formal') &&
  !wNavIds.has('hkm/math_arith_elem_l5_0') &&
  wPlain.length > 0 && wPlain.every(n => n.depth <= 1) &&
  wCapped.length <= 3 && wCapped.length > 0);

const daily = listChildNodes(km, 'society/daily-life', 20, 'classic').nodes;
const dailyNavigation = relevantClassicNodes(km, ['昨天做饭，晚上去健身']).map(node => node.id);
check('w7 日常生活五个子类可浏览，原话能匹配家务和运动',
  daily.length === 5 && daily.some(node => node.name === '作息与饮食') &&
  dailyNavigation.includes('society/daily-life/housework-and-shopping') &&
  dailyNavigation.includes('society/daily-life/leisure-and-sports') &&
  dailyNavigation.includes('society/daily-life'));

/* ── w8) 个人节点多对多绑定：独立存表，不动挂接与权重 ── */
km.exec("INSERT INTO classic_nodes (id, path, kind, created_at) VALUES ('personal/alpha', '个人母题 → 甲', 'personal', 1)");
km.exec("INSERT INTO classic_nodes (id, path, kind, created_at) VALUES ('personal/beta', '个人母题 → 乙', 'personal', 1)");
bindPersonalNode(km, 'personal/alpha', 'x-math');
bindPersonalNode(km, 'personal/alpha', 'hkm/formal');
bindPersonalNode(km, 'personal/beta', 'x-math');
bindPersonalNode(km, 'personal/alpha', 'x-math'); /* 重复绑定去重 */
const wAlphaBefore = listPersonalNodeBindings(km, 'personal/alpha');
const wMathBound = listNodeBoundPersonal(km, 'x-math');
const wUnbind1 = unbindPersonalNode(km, 'personal/alpha', 'hkm/formal');
const wUnbind2 = unbindPersonalNode(km, 'personal/alpha', 'hkm/formal'); /* 再解绑：false */
const wAlphaAfter = listPersonalNodeBindings(km, 'personal/alpha');
let wThrow1 = false; let wThrow2 = false; let wThrow3 = false;
try { bindPersonalNode(km, 'x-math', 'x-math'); } catch { wThrow1 = true; } /* 两端都必须是个人节点 */
try { bindPersonalNode(km, 'personal/alpha', 'personal/alpha'); } catch { wThrow2 = true; }
try { bindPersonalNode(km, 'nonexist/x', 'x-math'); } catch { wThrow3 = true; }
const wLabels = km.prepare('SELECT COUNT(*) AS n FROM topic_labels').get() as { n: number };
const wClassicRoots = listChildNodes(km, null, 50, 'classic');
const wPersonalRoots = listChildNodes(km, null, 50, 'personal');
check('w8 多对多绑定：一节点可绑多个通用节点、一通用节点可被多个个人节点绑；解绑幂等；kind 校验；不动 topic_labels；个人树独立',
  wAlphaBefore.length === 2 && wAlphaBefore.some(b => b.classicId === 'x-math') && wAlphaBefore.some(b => b.classicId === 'hkm/formal') &&
  wMathBound.length === 2 && wMathBound.map(b => b.personalId).sort().join(',') === 'personal/alpha,personal/beta' &&
  wUnbind1 === true && wUnbind2 === false && wAlphaAfter.length === 1 && wAlphaAfter[0]?.classicId === 'x-math' &&
  wThrow1 && wThrow2 && wThrow3 && wLabels.n === 1 &&
  !wClassicRoots.nodes.some(n => n.id === 'personal/alpha') &&
  wPersonalRoots.nodes.some(n => n.id === 'personal/alpha'));

/* ── w9) browse_nodes 工具冒烟（懒入库已发生：树在库则跳过插入） ── */
const wBrowseRoots = JSON.parse(execTool(km, 'browse_nodes', {})) as { nodes: { path: string }[]; error?: string };
const wBrowseQuery = JSON.parse(execTool(km, 'browse_nodes', { query: '数论', parent: '形式科学' })) as { nodes: { id: string }[]; error?: string };
const wBrowseBad = JSON.parse(execTool(km, 'browse_nodes', { parent: 'zzz-not-exist' })) as { error?: string };
check('w9 browse_nodes：根方向可用、分支内查询命中、坏父级报错',
  !wBrowseRoots.error && wBrowseRoots.nodes.some(n => n.path === '形式科学') &&
  !wBrowseQuery.error && wBrowseQuery.nodes.length > 0 &&
  !!wBrowseBad.error);

km.close();
rmSync(kmFile, { force: true });
rmSync(kmFile + '-wal', { force: true });
rmSync(kmFile + '-shm', { force: true });
console.log(ok ? 'KM ALL PASS' : 'KM HAS FAIL');
if (!ok) process.exitCode = 1;