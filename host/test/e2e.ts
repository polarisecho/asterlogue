/* M1 链路端到端验证 + 审查修复回归（REVIEW.md 四处理）+ 单次生成规格（docs/gpt/single-pass-topics.md）。
   跑法：在 host 目录 npm test。
   场景：
   a) 正常聊天：归档 → 换说法搜回 → 读原话；并断言请求布局（固定指令在前、召回块靠后、提问最后）；
   b) 召回范围：不命中本轮提问、不命中其他会话；
   c) 上游 503：发 failed，不落空回答；
   d) 客户端断开（工具轮后）：半截带 interrupted 状态落档、不进上下文/召回；
   h) 客户端断开（纯文本轮）：同 d，覆盖审查 #3 漏测场景；
   e) 重复请求结束检索，连续的新请求不受固定轮数限制，工具过程完整归档可回放；
   g/i) L1 摘要落库、真空轮记 none；
   sp/i2) 单次生成：一次请求同时得到摘要、L2 主题、经典/个人挂接（带权）与证据；
          L1 有意义而主题数组为空也记已处理；
   n) 空白/截断/格式损坏/失败重试语义；
   o) 旧库补算与显式重算（独立入口）、整份替换、权重参与主题排序；
   p) 空闲 worker 不再为已处理的新摘要补跑第二次 L2；
   q/r/s/t) 会话元数据、跨对话搜索与分页；个人短词按可检索范围注入常驻上下文（usage 只按需展开）；
    u) 分类修正（docs/gpt/classification-fix-and-rerun.md）：种子归属、老库迁移可反复且同键碰撞幂等、
       search_topics 分类范围（父含子、多选任一命中、与日期/对话筛选叠加）；
    v) 通用分类基础词表（host/src/basic-classification-seed.json，UNESCO Thesaurus 节选，CC-BY-SA-3.0-IGO）：老库幂等补种、重复初始化不变、文学→翻译分支与父类展开。 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startMock } from '../mock/mock-openai.ts';
import { sourceTime } from '../src/archive-time.ts';
import { archiveQuery } from '../src/archive-query.ts';
import { retryFailedSummary, start } from '../src/server.ts';
import { addMessage, addPendingSummary, addPersonalTerm, addRoundSummary, getMessage, linkTopic, linkTopicLabel, listClassicNodes, open, replayRows, resolvePersonalTerm, search, searchSummaries, searchTopics, expandNodeSelection, fixClassificationSeed, seedClassicTree, upsertTopic } from '../src/db.ts';
import { execTool } from '../src/server.ts';

const dbFile = join(process.cwd(), 'data', 'e2e-test.db');
rmSync(dbFile, { force: true });
rmSync(dbFile + '-wal', { force: true });
rmSync(dbFile + '-shm', { force: true });

/* m0 预置：模拟「重启时库里还留着 pending」——start() 必须立刻调度续做，不等下轮聊天（GPT 复现的边界）。 */
{
  const boot = open(dbFile);
  const u = addMessage(boot, 'boot-sess', 'user', '示例城在哪里设定过的？');
  const aRow = addMessage(boot, 'boot-sess', 'assistant', '示例城在第 3 天的设定里提到过。');
  addPendingSummary(boot, 'boot-sess', { sourceIds: [u.id, aRow.id], srcAt: u.at });
}

const mock = await startMock();
const srv = await start({
  port: 0,
  dbPath: 'data/e2e-test.db',
  baseUrl: `http://127.0.0.1:${mock.port}/v1`,
  model: 'mock',
  summarize: 'on', /* M2a：开每轮小摘要；单次生成后 L1+L2 在同一次整理请求里完成 */
  summaryTimeoutMs: 350,
});

/* 读 SSE 到结束，返回事件对象序列；客户端可带 AbortSignal。 */
async function chat(sessionId: string, text: string, signal?: AbortSignal): Promise<{ events: Record<string, unknown>[]; done?: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${srv.port}/api/chat`, {
    method: 'POST',
    /* connection: close —— 不留空闲 keep-alive 连接，进程才能干净退出（Windows 上 libuv 会断言）。 */
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ sessionId, text }),
    signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const events: Record<string, unknown>[] = [];
  let done: Record<string, unknown> | undefined;
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        if (!block.startsWith('data: ')) continue;
        const event = JSON.parse(block.slice(6)) as Record<string, unknown>;
        events.push(event);
        if (event.type === 'done') done = event;
      }
    }
  } catch {
    /* 客户端主动断开：读流抛错属预期，返回已收集事件 */
  }
  return { events, done };
}

/* 读 SSE 到结束的通用版（p 场景要对第二个服务实例发聊天）。 */
async function chat2(port: number, sessionId: string, text: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ sessionId, text }),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      while (buf.indexOf('\n\n') >= 0) {
        const cut = buf.indexOf('\n\n');
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        if (!block.startsWith('data: ')) continue;
        const event = JSON.parse(block.slice(6)) as Record<string, unknown>;
        if (event.type === 'done') return; /* 回答落档即可，剩余收尾交给空闲 worker */
      }
    }
  } catch { /* ignore */ }
}

const setMode = async (mode: string): Promise<void> => {
  await fetch(`http://127.0.0.1:${mock.port}/__mode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify({ mode }),
  });
};

const db = open(dbFile);
let ok = true;
const check = (name: string, cond: boolean, extra = ''): void => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) ok = false;
};
const types = (events: Record<string, unknown>[]): string => events.map(e => String(e.type)).join(',');
const rowsOf = (sessionId: string): { kind: string; role: string; content: string; status: string }[] =>
  db.prepare('SELECT kind, role, content, status FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as { kind: string; role: string; content: string; status: string }[];

/* ── m0) 重启续做：启动即调度 pending，全程没有聊天 ── */
let bootRow: { status: string } | undefined;
for (let i = 0; i < 40; i++) {
  bootRow = db.prepare("SELECT status FROM round_summaries WHERE session_id = 'boot-sess'").get() as { status: string } | undefined;
  if (bootRow && bootRow.status !== 'pending') break;
  await new Promise(r => setTimeout(r, 100));
}
check('m0 启动时库里 pending 立即被调度', bootRow?.status === 'done', JSON.stringify(bootRow));

/* ── a) 正常聊天 + 布局断言 ── */
const a = await chat('e2e', '示例城在哪里设定过的？');
console.log('a 事件序列:', types(a.events));
check('a 有 done 事件', !!a.done);
const aKinds = rowsOf('e2e').map(r => `${r.kind}/${r.role}`).join(',');
check('a 归档含工具声明与结果', aKinds === 'msg/user,tool_call/assistant,tool_result/tool,msg/assistant', aKinds);
/* 布局：取本轮第一请求（最后一条是提问）断言——第一条 system 是固定指令（不含 recall），
   recall 是独立 system 且位于提问之前。后续轮次的请求末尾是工具结果，不能用 last()。 */
const msgs = mock.all().find(r => r.messages[r.messages.length - 1]?.role === 'user' && r.messages[r.messages.length - 1]?.content === '示例城在哪里设定过的？')?.messages ?? [];
const recallIdx = msgs.findIndex(m => m.role === 'system' && (m.content ?? '').includes('<recall>'));
check('a 布局：固定指令在前且不含 recall', msgs[0]?.role === 'system' && !(msgs[0]?.content ?? '').includes('<recall>'));
check('a 布局：召回块靠后、提问最后', recallIdx > 0 && recallIdx === msgs.length - 2 && msgs[msgs.length - 1]?.role === 'user' && msgs[msgs.length - 1]?.content === '示例城在哪里设定过的？');
/* 换说法搜回 + 读原话 */
const hits = search(db, '示例城 设定出处', 5, 0);
check('a 换说法能搜回', hits.length > 0);
const finalRow = getMessage(db, String(a.done?.id ?? ''));
check('a 思考流独立于回答并可回放', a.events.some(e => e.type === 'reasoning' && e.text === '模拟思考') &&
  JSON.parse(finalRow?.meta || '{}').reasoning === '模拟思考片段' && !finalRow?.content.includes('模拟思考'));
check('a 最终回答可读且含关键词', (finalRow?.content ?? '').includes('示例城'));

/* ── b) 召回范围 ── */
const other = await chat('other', '示例城设定来源备注');
const otherUser = other.events.find(e => e.type === 'user') as { id: string } | undefined;
const older = addMessage(db, 'e2e', 'user', '早先登记的示例城设定出处');
for (let i = 0; i < srv.cfg.recentTurns; i++) addMessage(db, 'e2e', 'user', `填充 ${i}`);
const b = await chat('e2e', '示例城设定出处？');
const bRecall = b.events.find(e => e.type === 'recall') as { hits: { id: string }[] } | undefined;
const bUser = b.events.find(e => e.type === 'user') as { id: string } | undefined;
check('b 召回不命中本轮提问', !!bRecall && !!bUser && !bRecall.hits.some(h => h.id === bUser.id));
check('b 召回不命中其他会话', !!bRecall && !!otherUser && !bRecall.hits.some(h => h.id === otherUser.id));
check('b 召回仍能命中近期窗口之外的本会话原文', !!bRecall && bRecall.hits.some(hit => hit.id === older.id), `hits=${bRecall?.hits.length}`);

/* ── g) M2a：项目系统提示与 L1 每轮小摘要 ── */
/* m0 的启动摘要请求也在 captured 里，取第一条聊天请求（末尾是 a 的提问）。 */
const gMsgs = mock.all().find(r => r.messages[r.messages.length - 1]?.role === 'user' && r.messages[r.messages.length - 1]?.content === '示例城在哪里设定过的？')?.messages ?? [];
check('g 项目系统提示在固定指令区', (gMsgs[0]?.content ?? '').includes('星轨 AsterLogue'));
/* 摘要已改后台排队（聊天不等整理），轮询等落库。 */
let sums: { id: string; text: string; keywords: string; source_ids: string; at: number; src_at: number | null }[] = [];
for (let i = 0; i < 30; i++) {
  sums = db.prepare("SELECT id, text, keywords, source_ids, at, src_at FROM round_summaries WHERE session_id = ? AND status = 'done' ORDER BY at").all('e2e') as typeof sums;
  if (sums.length >= 2) break;
  await new Promise(r => setTimeout(r, 100));
}
check('g L1 小摘要按轮落库（后台不阻塞关流）', sums.length >= 2, `rows=${sums.length}`);
const sumSrc = JSON.parse(sums[0].source_ids) as string[];
check('g 小摘要指回本轮原文', sumSrc.length === 2 && sumSrc.every(id => !!getMessage(db, id)));
check('g 整理时间与出处时间分开且都有值', sums.every(s => s.at > 0 && (s.src_at ?? 0) > 0 && s.text.length > 0));
/* L1 接进检索：再问一句含旧话题词的话，召回事件应带小摘要命中（[s:ID] 可顺引用回原文）。 */
const g2 = await chat('e2e', '示例城 是什么');
const g2Recall = g2.events.find(e => e.type === 'recall') as { summaries: { id: string }[] } | undefined;
check('g L1 小摘要进召回', !!g2Recall && g2Recall.summaries.length > 0, JSON.stringify(g2Recall?.summaries));
/* 召回行带出处原文 id；工具表含 read_summary（打通 [s:ID]→原文）。 */
const g2Req = mock.last();
const g2RecallMsg = (g2Req?.messages ?? []).find((m: { role: string }) => m.role === 'system' && String(m.content).includes('<recall>'));
check('g 召回摘要行带 source m:', String(g2RecallMsg?.content ?? '').includes('source：m:'));
check('g 工具表含 read_summary', (g2Req?.tools ?? []).some((t: { function?: { name?: string } }) => t.function?.name === 'read_summary'));

/* ── sp) 单次生成：新回合只消耗一次整理请求，同时得到摘要、两类挂接、权重和证据 ── */
/* 先排空上一场景遗留的 pending，免得它们的整理请求混进计数。 */
for (let i = 0; i < 60; i++) {
  const pend = db.prepare("SELECT count(*) AS n FROM round_summaries WHERE status = 'pending'").get() as { n: number };
  if (!pend.n) break;
  await new Promise(r => setTimeout(r, 100));
}
const spCount = (): number => mock.all().filter(r => String(r.messages.at(-2)?.content ?? '').startsWith('只执行单次回合整理')).length;
const spTerm = addPersonalTerm(db, '署名归属回归', ['署名归属别名'], '讨论作品如何署名时使用');
const spPrior = addMessage(db, 'sp-sess', 'user', '此前聊过哲学和人格同一性。');
const spPriorReply = addMessage(db, 'sp-sess', 'assistant', '不应进入前文窗口的助手完整原话');
const spClock = Date.now();
db.prepare('UPDATE messages SET at = ? WHERE id = ?').run(spClock - 5000, spPrior.id);
db.prepare('UPDATE messages SET at = ? WHERE id = ?').run(spClock - 4000, spPriorReply.id);
addRoundSummary(db, 'sp-sess', { text: '此前讨论人格同一性的已有摘要', keywords: [], sourceIds: [spPrior.id, spPriorReply.id], srcAt: spClock - 5000 });
const spLater = addMessage(db, 'sp-sess', 'user', '我想引用回声这句。后续澄清作品的署名问题。');
const spOther = addMessage(db, 'sp-other', 'user', '另一分支的后续原话');
db.prepare('UPDATE messages SET at = ? WHERE id IN (?, ?)').run(spClock + 60_000, spLater.id, spOther.id);
const spBefore = spCount();
const spScopedTerm = addPersonalTerm(db, '署名口径', [], '作品归属的另一种署名说法');
const spExistingTopic = upsertTopic(db, '作者性', [], '', 'sp-sess');
linkTopicLabel(db, spExistingTopic.id, 'personal', spScopedTerm.id, 1, 'sp-existing');
const spOtherTerm = addPersonalTerm(db, '外部主题用词', [], '这个简介不应进入本次复用匹配');
const spOtherTopic = upsertTopic(db, '无关主题', [], '', 'sp-other');
linkTopicLabel(db, spOtherTopic.id, 'personal', spOtherTerm.id, 1, 'sp-other-existing');
const spOriginalText = '署名归属怎么算？署名归属别名用于作品归属辨析。署名甲、署名乙、署名丙是三个专名。还可以说归属署名别写。';
const spChat = await chat('sp-sess', spOriginalText);
check('sp 本轮有 done', !!spChat.done);
let spRow: { status: string; topics_at: number; text: string; id: string } | undefined;
for (let i = 0; i < 40; i++) {
  spRow = db.prepare("SELECT id, status, topics_at, text FROM round_summaries WHERE session_id = 'sp-sess' ORDER BY src_at DESC, at DESC LIMIT 1").get() as typeof spRow;
  if (spRow && spRow.status !== 'pending') break;
  await new Promise(r => setTimeout(r, 100));
}
check('sp 一次整理请求即 done', spRow?.status === 'done', JSON.stringify(spRow));
check('sp 完成的新回合只消耗一次整理请求', spCount() - spBefore === 1, `delta=${spCount() - spBefore}`);
/* 请求内容：常驻输入带本轮原话 ID、可复用主题目录、经典词表（只含经典）、个人分类节点与个人短词表。 */
const spReq = mock.all().filter(r => String(r.messages.at(-2)?.content ?? '').startsWith('只执行单次回合整理')).at(-1);
const answeredReq = mock.all()[mock.all().indexOf(spReq!) - 1];
check('即时整理沿用实际请求、工具和回答', !!answeredReq && spReq?.messages.at(-3)?.role === 'assistant' &&
  JSON.stringify(spReq.messages.slice(0,-3)) === JSON.stringify(answeredReq.messages) &&
  JSON.stringify(spReq.tools) === JSON.stringify(answeredReq.tools));
const spPayload = JSON.parse(String(spReq?.messages?.at(-1)?.content ?? '{}')) as
  { messages?: { id: string }[]; previous_turns?: { id: string; round_summary?: string }[]; following_user?: { id: string }[]; existing_topics?: unknown[]; classic_nodes?: { id: string }[]; personal_nodes?: { id: string }[]; personal_terms?: { id?: string; name: string; aliases?: string[] }[] };
const datedPayload = JSON.parse(String(spReq?.messages.at(-1).content));
const midnight = sourceTime(Date.parse('2025-12-31T16:00:01Z'), '昨天、今天和明天');
check('按北京时间跨年换算，不给模糊时间强加日期', midnight.spoken_at === '2026-01-01 00:00:01' &&
  midnight.relative_dates?.昨天 === '2025-12-31' && midnight.relative_dates?.今天 === '2026-01-01' &&
  midnight.relative_dates?.明天 === '2026-01-02' && !sourceTime(spClock, '这两天').relative_dates &&
  sourceTime(null, '今天').spoken_at === null);
check('整理模型按每条原话读取发言时间', String(spReq?.messages.at(-2)?.content).includes('禁止按整理时间推算') &&
  [...datedPayload.messages, ...datedPayload.previous_turns, ...datedPayload.following_user]
    .every(row => row.spoken_at === sourceTime(getMessage(db, row.id)!.at, row.content).spoken_at));
check('sp 输入含原话 ID、主题目录、经典词表与个人词表',
  (spPayload.messages ?? []).every(m => !!m.id) && Array.isArray(spPayload.existing_topics) &&
  (spPayload.classic_nodes ?? []).length > 0 && Array.isArray(spPayload.personal_terms));
check('sp 同分支前文用用户原话和已有摘要，后文只取后续用户原话',
  spPayload.previous_turns?.length === 1 && spPayload.previous_turns[0].id === spPrior.id &&
  spPayload.previous_turns[0].round_summary === '此前讨论人格同一性的已有摘要' &&
  spPayload.following_user?.length === 1 && spPayload.following_user[0].id === spLater.id);
check('sp 查询原话时按需返回同分支后续用户问题',
  JSON.parse(execTool(db, 'read_message', { id: spPriorReply.id, following_user: 3 }))
    .following_user.some((row: { id: string }) => row.id === spLater.id));
check('sp 个人短词表带词名和别名，不发数据库 ID',
  (spPayload.personal_terms ?? []).some(t => t.name === spTerm.name && t.aliases?.includes('署名归属别名')) &&
  (spPayload.personal_terms ?? []).every(t => t.id === undefined));
check('sp 经典候选只含经典节点，个人分类节点进个人候选',
  !(spPayload.classic_nodes ?? []).some(n => n.id === 'writing/echo-continuation') &&
  (spPayload.personal_nodes ?? []).some(n => n.id === 'writing/echo-continuation'));
const spTopic = db.prepare("SELECT id FROM topics WHERE name = '作者性' AND session_id = 'sp-sess'").get() as { id: string } | undefined;
check('sp 摘要与主题一起落档（topics_at 置位）', !!spTopic && (spRow?.topics_at ?? 0) > 0 && spRow.text.length > 0, JSON.stringify(spRow));
const spLabels = spTopic ? (db.prepare('SELECT label_kind, label_id, weight FROM topic_labels WHERE topic_id = ?').all(spTopic.id) as
  { label_kind: string; label_id: string; weight: number }[]) : [];
const spClassic = spLabels.find(l => l.label_kind === 'classic');
check('sp 经典分类按词表 ID 挂接且权重 3', !!spClassic && spClassic.weight === 3 &&
  !!db.prepare('SELECT id FROM classic_nodes WHERE id = ?').get(spClassic.label_id), JSON.stringify(spClassic));
check('sp 同时选父节点和子节点时只挂子节点',
  spLabels.some(label => label.label_id === 'philosophy/personal-identity') &&
  !spLabels.some(label => label.label_id === 'philosophy'));
check('sp 用户原话未出现的助手新词不自动入库',
  !db.prepare('SELECT 1 FROM personal_terms WHERE name = ?').get('模拟助手自行概括的专词'));
check('sp 有用户原话依据的三个新词都能入库，不按数量截断',
  ['署名甲', '署名乙', '署名丙'].every(name =>
    spLabels.some(label => label.label_id === resolvePersonalTerm(db, name))));
const spMatch = mock.all().findLast(r => r.messages[0]?.content?.startsWith('只匹配拟新增的个人词'));
const spMatchBody = String(spMatch?.messages[1]?.content ?? '');
check('sp 新词按目标主题已有简介匹配，复用旧 ID 且不创建重复词',
  spMatchBody.includes('作品归属的另一种署名说法') && !spMatchBody.includes('这个简介不应进入本次复用匹配') &&
  spLabels.some(label => label.label_id === spScopedTerm.id && label.weight === 2) &&
  !resolvePersonalTerm(db, '归属署名别写'));
const spPersonal = spLabels.find(label => label.label_kind === 'personal' && label.label_id === spTerm.id);
check('sp 个人标签按别名复用原 ID，挂接权重 2',
  spPersonal?.label_id === spTerm.id && spPersonal.weight === 2, JSON.stringify(spPersonal));
const spOverview = JSON.parse(execTool(db, 'read_topic', { id: spTopic?.id, overview: true }));
const spTag = JSON.parse(execTool(db, 'read_personal_tag', { tag: '署名归属别名', query: '出处', limit: 1 }));
const spOriginal = JSON.parse(execTool(db, 'read_message', { id: spTag.summaries?.[0]?.user_message_ids?.[0] }));
const spRelations = JSON.parse(execTool(db, 'read_relations', { tag: '署名归属别名' })).results;
const spMonologue = spRelations.find((row: { form?: string }) => row.form === 'monologue');
const spSuggestion = spRelations.find((row: { act: string }) => row.act === 'suggest');
const spRelationApi = await fetch(`http://127.0.0.1:${srv.port}/api/relations?role=assistant&form=monologue&query=${encodeURIComponent('回声')}`)
  .then(response => response.json());
const spNoteOnly = JSON.parse(execTool(db, 'read_personal_tag', { tag: '署名归属别名' }));
check('sp 关系按片段指向，支持引用不会确认同一条 AI 回复里的另一项建议',
  spRelations.length === 3 && spMonologue?.confirmation === 'supported' &&
  spMonologue.response?.message_id === spLater.id && spSuggestion?.confirmation === 'unconfirmed' &&
  spRelationApi.results.length === 1 && spRelationApi.results[0].message_id === spMonologue.message_id);
check('sp 标签简介默认不展开摘要或关系', !!spNoteOnly.usage && !spNoteOnly.summaries && !spNoteOnly.relations);
check('sp 逐级查找：主题只给标签名，选中标签才给简介与摘要，再按 ID 查用户原话',
  spOverview.links.length === 0 && spOverview.personalTags.some((tag: { id: string; usage?: string }) =>
    tag.id === spTerm.id && tag.usage === undefined) &&
  spTag.usage === '讨论作品如何署名时使用\n\n用于作品归属辨析' && spTag.summaries.length === 1 &&
  spTag.summaries[0].id === spRow?.id && spTag.summaries[0].user_message_ids.length === 1 &&
  spOriginal.role === 'user' && spOriginal.content === spOriginalText);
check('sp 个人分类节点也按个人标签挂接（权重 1）',
  spLabels.some(l => l.label_kind === 'personal' && l.label_id === 'writing/echo-continuation' && l.weight === 1),
  JSON.stringify(spLabels));
const spL0 = spTopic ? (db.prepare("SELECT m.role FROM topic_links tl JOIN messages m ON m.id = tl.target_id WHERE tl.topic_id = ? AND tl.kind = 'l0'").all(spTopic.id) as { role: string }[]) : [];
check('sp 证据只挂本轮用户原话', spL0.length === 1 && spL0[0].role === 'user', JSON.stringify(spL0));

/* ── i2) L1 有意义而 L2 暂无合适主题：摘要落档、主题数组为空、记已处理 ── */
await setMode('sum-topics-none');
await chat('topics-none-sess', '示例城在哪里设定过的？');
let tnRow: { id: string; status: string; topics_at: number; text: string } | undefined;
for (let i = 0; i < 40; i++) {
  tnRow = db.prepare("SELECT id, status, topics_at, text FROM round_summaries WHERE session_id = 'topics-none-sess'").get() as typeof tnRow;
  if (tnRow && tnRow.status !== 'pending') break;
  await new Promise(r => setTimeout(r, 100));
}
check('i2 摘要落档、主题数组为空、记已处理', tnRow?.status === 'done' && tnRow.text.length > 0 && (tnRow?.topics_at ?? 0) > 0, JSON.stringify(tnRow));
const tnLinks = tnRow ? (db.prepare('SELECT COUNT(*) c FROM topic_links WHERE src = ?').get(tnRow.id) as { c: number }).c : -1;
check('i2 没有主题挂接且没有发过独立整理请求', tnLinks === 0 &&
  mock.all().filter(r => String(r.messages[0]?.content ?? '').includes('主题整理')).length === 0, `links=${tnLinks}`);
await setMode('normal');

/* ── i) 「确实无内容」与「还没整理成功」分开 ── */
await setMode('sum-none');
await chat('none-sess', '你好呀');
let noneRows: { status: string; text: string }[] = [];
for (let i = 0; i < 40; i++) {
  noneRows = db.prepare('SELECT status, text FROM round_summaries WHERE session_id = ?').all('none-sess') as typeof noneRows;
  /* 等 worker 把 pending 整理成终态（none），而不是行一登记就停。 */
  if (noneRows.length === 1 && noneRows[0].status !== 'pending') break;
  await new Promise(r => setTimeout(r, 100));
}
check('i 无内容轮记 none 终态', noneRows.length === 1 && noneRows[0].status === 'none' && noneRows[0].text === '', JSON.stringify(noneRows));
check('i none 不进召回', searchSummaries(db, '你好', 5, { sessionId: 'none-sess' }).length === 0);
await setMode('normal');

/* ── j) 摘要可续做：登记 pending → 被聊天抢占 → 空闲续跑完成 ── */
const jChat = await chat('retry-sess', '问一句示例城');
check('j 本轮有 done', !!jChat.done);
let pendingSeen = 0;
for (let i = 0; i < 8; i++) {
  pendingSeen = db.prepare("SELECT COUNT(*) AS n FROM round_summaries WHERE session_id = 'retry-sess' AND status = 'pending'").get() as { n: number };
  if (pendingSeen.n > 0) break;
  await new Promise(r => setTimeout(r, 50));
}
check('j 回答完成即登记待整理', pendingSeen.n > 0, `pending=${pendingSeen.n}`);
/* 抢占：紧接着第二句聊天进来 */
await chat('retry-sess', '再问一句示例城');
let jDone = 0;
for (let i = 0; i < 80; i++) {
  jDone = db.prepare("SELECT COUNT(*) AS n FROM round_summaries WHERE session_id = 'retry-sess' AND status = 'done'").get() as { n: number };
  const pend = db.prepare("SELECT COUNT(*) AS n FROM round_summaries WHERE session_id = 'retry-sess' AND status = 'pending'").get() as { n: number };
  if (jDone.n === 2 && pend.n === 0) break;
  await new Promise(r => setTimeout(r, 100));
}
check('j 抢占后空闲续跑，两条摘要都完成', jDone.n === 2, `done=${jDone.n}`);

/* ── k) [s:ID] 展开原文：工具与 HTTP 端点都拿到出处消息 ── */
const kTool = JSON.parse(execTool(db, 'read_summary', { id: sums[0].id })) as { text: string; sources: { role: string; content: string }[] };
check('k read_summary 拿到出处原文', kTool.sources.length === 1 && kTool.sources.some(s => s.role === 'user' && s.content.includes('示例城')), JSON.stringify(kTool.sources.map(s => s.role)));
const kRes = await fetch(`http://127.0.0.1:${srv.port}/api/summary/${sums[0].id}`);
const kJson = kRes.ok ? (await kRes.json()) as { sources: unknown[] } : null;
check('k /api/summary 端点可展开', !!kJson && kJson.sources.length === 2);
/* 模型常把引用前缀原样塞进工具参数（"s:…"/"m:…"），execTool 要剥掉再查。 */
const kPref = JSON.parse(execTool(db, 'read_summary', { id: 's:' + sums[0].id })) as { sources: unknown[] };
check('k 带 s: 前缀且默认只展开用户原话', kPref.sources.length === 1);
check('k 明确需要时可展开助手原文', JSON.parse(execTool(db, 'read_summary',
  { id: sums[0].id, include_assistant: true })).sources.length === 2);
const kPrefM = execTool(db, 'read_message', { id: 'm:' + kTool.sources[0].id });
check('k 带 m: 前缀也能读原话', kPrefM.includes('示例城'), kPrefM.slice(0, 40));

/* ── n) 截断摘要不入库（GPT 复现：finish_reason=length 不得标 done） ── */
await setMode('trunc-summary');
await chat('trunc-sess', '再问一句示例城');
let nRow: { status: string; attempts: number } | undefined;
for (let i = 0; i < 60; i++) {
  nRow = db.prepare("SELECT status, attempts FROM round_summaries WHERE session_id = 'trunc-sess'").get() as { status: string; attempts: number } | undefined;
  if (nRow && nRow.status !== 'pending') break;
  await new Promise(r => setTimeout(r, 100));
}
check('n 截断摘要不标 done，转 failed', nRow?.status === 'failed', JSON.stringify(nRow));
check('n 失败次数计入上限', (nRow?.attempts ?? 0) >= 3, `attempts=${nRow?.attempts}`);
const truncated = db.prepare("SELECT id, failures FROM round_summaries WHERE session_id = 'trunc-sess'").get() as { id: string; failures: string };
check('n 每次截断保留尝试序号、结束原因和收到的字符数', (JSON.parse(truncated.failures) as
  { reason: string; attempt: number; finishReason: string; receivedChars: number }[])
  .every((log, i, rows) => rows.length === 3 && log.reason === 'truncated' && log.finishReason === 'length' && log.attempt === i + 1 && log.receivedChars > 0));
await setMode('summary-errors');
const diagnostics = ['http_error', 'timeout', 'incomplete_stream', 'empty', 'invalid_format', 'upstream_error'];
for (const reason of diagnostics) await chat('diag-' + reason, reason);
for (let i = 0; i < 130; i++) {
  const pending = db.prepare("SELECT count(*) AS n FROM round_summaries WHERE session_id LIKE 'diag-%' AND status='pending'").get() as { n: number };
  if (!pending.n) break;
  await new Promise(r => setTimeout(r, 100));
}
for (const reason of diagnostics) {
  const row = db.prepare('SELECT id FROM round_summaries WHERE session_id = ?').get('diag-' + reason) as { id: string };
  const res = await fetch(`http://127.0.0.1:${srv.port}/api/summary/${row.id}`, { headers: { connection: 'close' } });
  const view = await res.json() as { status: string; attempts: number; failures: { reason: string; httpStatus?: number; receivedChars: number }[] };
  check(`n 摘要诊断 ${reason}`, view.status === 'failed' && view.attempts === 3 && view.failures.length === 3 &&
    view.failures.every(item => item.reason === reason && (reason !== 'http_error' || item.httpStatus === 503)), JSON.stringify(view.failures));
}
const timeoutRow = db.prepare("SELECT id FROM round_summaries WHERE session_id = 'diag-timeout'").get() as { id: string };
const retryFailed = await retryFailedSummary(db, srv.cfg, timeoutRow.id);
check('n 手动指定失败摘要只试一次并保留旧诊断',
  retryFailed?.status === 'failed' && retryFailed.attempts === 4 && retryFailed.failures[3]?.reason === 'timeout');
await setMode('normal');
const recovered = await retryFailedSummary(db, srv.cfg, truncated.id);
check('n 指定重试成功后提交摘要并保留过去三次失败', recovered?.status === 'done' && recovered.attempts === 3 && recovered.failures.length === 3);

/* ── o) 旧库补算与显式重算（独立入口）+ 展开预算 + 换措辞召回 ── */
/* 单次生成后新摘要都带 topics_at；手动整理入口只处理旧库遗留行（status=done 且 topics_at=0）。
   先造一条旧格式行（addRoundSummary 落库即 done、topics_at=0）。 */
const oOldSrcs = JSON.parse(sums[0].source_ids || '[]') as string[];
const oOldAt = (db.prepare('SELECT at FROM messages WHERE id = ?').get(oOldSrcs[0]) as { at: number }).at;
addRoundSummary(db, 'e2e', { text: '旧库遗留摘要', keywords: [], sourceIds: oOldSrcs, srcAt: oOldAt });
const oOld = db.prepare("SELECT id FROM round_summaries WHERE session_id = 'e2e' AND status = 'done' AND topics_at = 0 ORDER BY at DESC LIMIT 1").get() as { id: string };
const oCons = (await (await fetch(`http://127.0.0.1:${srv.port}/api/topics/consolidate`, {
  method: 'POST',
  headers: { connection: 'close' },
})).json()) as { topics: number; links: number; error?: string };
check('o 旧库补算成功（只处理 topics_at=0 的遗留行）', !oCons.error && oCons.topics > 0 && oCons.links > 0, JSON.stringify(oCons));
const topicRow = db.prepare("SELECT id FROM topics WHERE name = '作者性' AND session_id = 'e2e'").get() as { id: string } | undefined;
check('o 主题有稳定 ID', !!topicRow);
const oLinks = topicRow ? (db.prepare('SELECT kind, label, target_id FROM topic_links WHERE topic_id = ?').all(topicRow.id) as { kind: string; label: string }[]) : [];
check('o 挂 L1 摘要', oLinks.some(l => l.kind === 'l1'));
/* 归属第一版只分用户/AI：不再存整轮 label，展开时读 role。 */
check('o 不再复制整轮归属 label', oLinks.every(l => l.label === ''), JSON.stringify(oLinks.map(l => l.label)));
const oL0Roles = topicRow ? (db.prepare("SELECT m.role FROM topic_links tl JOIN messages m ON m.id = tl.target_id WHERE tl.topic_id = ? AND tl.kind = 'l0'").all(topicRow.id) as { role: string }[]) : [];
check('o 证据只挂支撑原话（mock 给用户那句，不复制助手）', oL0Roles.length > 0 && oL0Roles.every(r => r.role === 'user'), JSON.stringify(oL0Roles));
/* 安全重跑：不重算被 topics_at 闸门挡住；重算链接数不翻倍。 */
const oCons2 = (await (await fetch(`http://127.0.0.1:${srv.port}/api/topics/consolidate`, { method: 'POST', headers: { connection: 'close' } })).json()) as { topics: number; links: number; error?: string };
check('o 第二次整理被 topics_at 闸门挡住', !!oCons2.error && oCons2.topics === 0, JSON.stringify(oCons2));
const oSrcLinks = (): number => (db.prepare('SELECT COUNT(*) c FROM topic_links WHERE src = ?').get(oOld.id) as { c: number }).c;
const oBefore3 = oSrcLinks();
const oCons3 = (await (await fetch(`http://127.0.0.1:${srv.port}/api/topics/consolidate`, {
  method: 'POST',
  headers: { connection: 'close', 'content-type': 'application/json' },
  body: JSON.stringify({ recompute: true }),
})).json()) as { topics: number; links: number; error?: string };
check('o 重算成功且旧摘要名下链接不翻倍', !oCons3.error && oSrcLinks() === oBefore3 && oBefore3 > 0, JSON.stringify(oCons3));
/* 别名当新名字：复用同一主题 ID（GPT 审查：别名当新名会另分配 ID）。 */
const oAlias = upsertTopic(db, '署名', [], '', 'e2e');
check('o 别名当名字复用同 ID', oAlias.id === topicRow?.id, `${oAlias.id} vs ${topicRow?.id}`);
/* 展开预算：默认概况 + 按时序少量片段（L0 截断标 snipped、上限 8 条）；deep 才全量。 */
const longText = '长原话'.repeat(80); /* 240 字，> 默认片段上限 */
const longId = addMessage(db, 'e2e', 'user', longText).id;
const bTopic = upsertTopic(db, '预算测试主题', ['预算'], '测展开预算');
linkTopic(db, bTopic.id, 'l0', longId, '', '');
const oToolDef = JSON.parse(execTool(db, 'read_topic', { id: bTopic.id })) as { total: number; deep: boolean; links: { text: string; snipped: boolean }[] };
check('o 默认展开截断原话并标 snipped', oToolDef.links[0]?.snipped === true && oToolDef.links[0].text.length <= 161 && oToolDef.total === 1 && !oToolDef.deep, JSON.stringify(oToolDef.links[0]));
for (let i = 0; i < 10; i++) linkTopic(db, bTopic.id, 'l0', addMessage(db, 'e2e', 'user', `短原话${i}`).id, '', '');
const oToolCap = JSON.parse(execTool(db, 'read_topic', { id: bTopic.id })) as { total: number; links: unknown[] };
check('o 默认展开上限 8 条', oToolCap.total === 11 && oToolCap.links.length === 8, `total=${oToolCap.total} links=${oToolCap.links.length}`);
const oToolDeep = JSON.parse(execTool(db, 'read_topic', { id: bTopic.id, deep: true })) as { deep: boolean; links: { text: string; snipped: boolean }[] };
check('o 深档展开给全文', oToolDeep.deep && oToolDeep.links[0]?.snipped === false && oToolDeep.links[0].text.length === longText.length, `len=${oToolDeep.links[0]?.text.length}`);
/* 整份替换（GPT 复现：同一条摘要第一次挂旧+留存，第二次改挂留存+新并撤掉跨轮证据，
   旧链接不能残留；别的摘要还引用的原文要继续显示）。先伪造两条旧挂接，再重算。 */
const doneIds = db.prepare("SELECT id FROM round_summaries WHERE status = 'done' ORDER BY at").all() as { id: string }[];
const oldTopic = upsertTopic(db, '旧主题', [], '伪造的旧挂接');
const otherMsg = db.prepare("SELECT id FROM messages WHERE role = 'user' ORDER BY at LIMIT 1").get() as { id: string };
linkTopic(db, oldTopic.id, 'l0', longId, '', doneIds[0].id); /* 这条摘要名下、重算结果里没有 → 该被整份替换删掉 */
linkTopic(db, oldTopic.id, 'l0', otherMsg.id, '', 'ghost-summary'); /* 别的摘要名下（不在本次整理计划里）→ 继续显示 */
linkTopic(db, oldTopic.id, 'l1', doneIds[1].id, '', 'ghost-summary');
const retainedLabels = db.prepare("SELECT topic_id, label_id, weight, src FROM topic_labels WHERE label_kind = 'personal'").all();
check('o 标签说明可在读主题时展开', retainedLabels.some(row =>
  execTool(db, 'read_topic', { id: row.topic_id }).includes('讨论作品如何署名时使用')));
linkTopicLabel(db, oldTopic.id, 'classic', listClassicNodes(db)[0].id, 3, doneIds[0].id);
const oCons4 = (await (await fetch(`http://127.0.0.1:${srv.port}/api/topics/consolidate`, {
  method: 'POST',
  headers: { connection: 'close', 'content-type': 'application/json' },
  body: JSON.stringify({ recompute: true }),
})).json()) as { topics: number; links: number; error?: string };
const cnt = (topicId: string, kind: string, targetId: string): number =>
  (db.prepare('SELECT COUNT(*) c FROM topic_links WHERE topic_id = ? AND kind = ? AND target_id = ?').get(topicId, kind, targetId) as { c: number }).c;
check('o 重算整份替换：撤掉的旧证据不残留', !oCons4.error && cnt(oldTopic.id, 'l0', longId) === 0, JSON.stringify(oCons4));
check('o 重算保留仍适用的标签并清掉撤销主题的标签', retainedLabels.length > 0 &&
  retainedLabels.every(row => !!db.prepare("SELECT 1 FROM topic_labels WHERE topic_id=? AND label_id=? AND weight=? AND src=?")
    .get(row.topic_id, row.label_id, row.weight, row.src)) &&
  !db.prepare("SELECT 1 FROM topic_labels WHERE topic_id=? AND src=?").get(oldTopic.id, doneIds[0].id));
check('o 重算整份替换：别的摘要还引用的原文继续显示', cnt(oldTopic.id, 'l0', otherMsg.id) === 1 && cnt(oldTopic.id, 'l1', doneIds[1].id) === 1);
/* 验收用例 1：换措辞能找到主题（机器写的小说，最后该挂谁的名字）。 */
const oChat = await chat('e2e', '机器写的小说，最后该挂谁的名字？');
const oRecall = oChat.events.find(e => e.type === 'recall') as { topics: { id: string; name: string }[] } | undefined;
check('o 换措辞命中主题', !!oRecall && oRecall.topics.some(t => t.name === '作者性'), JSON.stringify(oRecall?.topics));
const oReq = mock.last();
const oRecallMsg = (oReq?.messages ?? []).find((m: { role: string }) => m.role === 'system' && String(m.content).includes('<recall>'));
check('o 召回块带 <topics> 段与 [t:ID]', String(oRecallMsg?.content ?? '').includes('<topics>') && String(oRecallMsg?.content ?? '').includes('[t:'));
check('o 工具表含 read_topic', (oReq?.tools ?? []).some((t: { function?: { name?: string } }) => t.function?.name === 'read_topic'));
/* 展开原话带说话人与时间（归属读 role，不再靠 label）。 */
const oTool = topicRow ? (JSON.parse(execTool(db, 'read_topic', { id: 't:' + topicRow.id })) as { links: { kind: string; role?: string; at: string | null; text: string }[] }) : { links: [] };
check('o read_topic 展开 L0 原话带角色与时间', oTool.links.some(l => l.kind === 'l0' && l.role === 'user' && !!l.at && l.text.length > 0));
check('o read_topic 带 t: 前缀也能展开', topicRow ? execTool(db, 'read_topic', { id: 't:' + topicRow.id }).includes('作者性') : false);
/* 截断引用前缀解析（GPT 审查：截短的 [m:ID] 网页点不开）。 */
const oPref = execTool(db, 'read_message', { id: longId.slice(0, 8) });
check('o read_message 前缀补全截断 ID', oPref.includes('长原话'), oPref.slice(0, 20));
/* 权重接入主题检索排序：同词面命中时，挂接权重高的主题排前。 */
const wtNode = listClassicNodes(db)[0].id;
const wt1 = upsertTopic(db, '权重高分主题', ['权重测试'], '权重排序甲', 'e2e');
const wt2 = upsertTopic(db, '权重低分主题', ['权重测试'], '权重排序乙', 'e2e');
linkTopicLabel(db, wt1.id, 'classic', wtNode, 3, '');
linkTopicLabel(db, wt2.id, 'classic', wtNode, 1, '');
const wRank = searchTopics(db, '权重测试', 5, 0);
check('o 权重参与主题排序（3 在 1 之前）',
  wRank.findIndex(h => h.id === wt1.id) >= 0 && wRank.findIndex(h => h.id === wt2.id) >= 0 &&
  wRank.findIndex(h => h.id === wt1.id) < wRank.findIndex(h => h.id === wt2.id),
  JSON.stringify(wRank.map(h => `${h.id}@${h.score.toFixed(3)}`)));

/* ── c) 上游 503 ── */
await setMode('fail503');
const c = await chat('fail503', '示例城在哪里设定过的？');
console.log('c 事件序列:', types(c.events));
check('c 发 failed 且无 done', c.events.some(e => e.type === 'failed') && !c.events.some(e => e.type === 'done'));
const cRows = rowsOf('fail503');
check('c 不落空回答（只有用户行）', cRows.length === 1 && cRows[0].kind === 'msg' && cRows[0].role === 'user', JSON.stringify(cRows.map(r => r.kind)));
await setMode('normal');

/* ── d) 客户端断开：半截回复不落档 ── */
await setMode('slow');
const ac = new AbortController();
const dPromise = chat('abort', '说说示例城', ac.signal).catch(() => ({ events: [] as Record<string, unknown>[], done: undefined }));
await new Promise(r => setTimeout(r, 200)); /* 让第一轮工具调用完成、第二轮流到半截 */
ac.abort();
await dPromise;
await new Promise(r => setTimeout(r, 300)); /* 等服务端收尾 */
const dRows = rowsOf('abort');
/* 新语义（审查 #3）：半截带 status=interrupted 落档，但不进上下文/召回；正式回答仍不落。 */
check('d 断开后不落半截正式回答', dRows.every(r => !(r.kind === 'msg' && r.role === 'assistant' && r.status !== 'interrupted')), JSON.stringify(dRows.map(r => r.kind + '/' + r.role + '/' + r.status)));
check('d 半截按 interrupted 状态落档', dRows.some(r => r.kind === 'msg' && r.role === 'assistant' && r.status === 'interrupted'));
check('d 用户行与已完成工具行仍在', dRows.some(r => r.kind === 'msg' && r.role === 'user'));
await setMode('normal');

/* ── h) 纯文本打断：半截带状态落档、不进召回（GPT 审查 #3 漏测场景） ── */
await setMode('slow-text');
const acH = new AbortController();
const hPromise = chat('abort-text', '说说示例城', acH.signal).catch(() => ({ events: [] as Record<string, unknown>[], done: undefined }));
await new Promise(r => setTimeout(r, 150)); /* 上游已发半截、还在 sleep */
acH.abort();
const h = await hPromise;
console.log('h 事件序列:', types(h.events));
await new Promise(r => setTimeout(r, 300)); /* 等服务端收尾落档，与 d 一致 */
const hRows = rowsOf('abort-text');
const half = hRows.filter(r => r.kind === 'msg' && r.role === 'assistant');
check('h 半截按 interrupted 状态落档', half.length === 1 && half[0].status === 'interrupted', JSON.stringify(hRows.map(r => `${r.kind}/${r.role}/${r.status}`)));
check('h 半截内容确实是半截', (half[0]?.content ?? '').includes('半截'));
const hSearch = search(db, '半截', 5, 0);
check('h 半截不进召回', !hSearch.some(x => x.id === half[0]?.id));
const hRecent = db.prepare("SELECT * FROM messages WHERE session_id = 'abort-text' AND kind = 'msg' AND role != 'tool' AND status <> 'interrupted' ORDER BY at").all() as unknown[];
check('h 半截不进近期上下文', hRecent.length === 1, `recent=${hRecent.length}`);
await setMode('normal');

/* ── e) 工具轮数用尽 ── */
await setMode('endless-tool');
const e = await chat('endless', '轮数用尽测试');
console.log('e 事件序列:', types(e.events));
check('e 重复工具请求会复用，并在停止检索后生成最终回答', !!e.done && e.events.some(x => x.type === 'finalizing') && e.events.some(x => x.type === 'tool' && x.reused === true));
const eRows = replayRows(db, 'endless');
const toolResults = eRows.filter(r => r.kind === 'tool_result');
check('e 两轮重复工具过程完整归档', toolResults.length === 2, `tool_result=${toolResults.length}`);
check('e 回放顺序号递增且带 call_id', eRows.every((r, i) => i === 0 || r.seq > eRows[i - 1].seq) && toolResults.every(r => r.call_id));
const eAnswer = eRows.find(r => r.kind === 'msg' && r.role === 'assistant');
const eMetrics = JSON.parse(eAnswer?.meta ?? '{}').metrics;
check('e 最终回答带真实提示 token 和引擎解码速度', eMetrics?.promptTokens === 12 && eMetrics?.engineSpeed && eMetrics?.tokensPerSecond === 101.2);
await setMode('many-tools');
const eCap = await chat('tool-cap', '许多不同的搜索');
check('e 连续 15 次不同工具请求不因固定轮数提前收尾', !!eCap.done && !eCap.events.some(x => x.type === 'finalizing') &&
  replayRows(db, 'tool-cap').filter(r => r.kind === 'tool_result').length === 15);
const engineModel = await fetch(`http://127.0.0.1:${srv.port}/api/model`, { headers: { connection: 'close' } }).then(r => r.json());
check('e 上下文窗口来自模型 API', engineModel.contextWindow === 131072);

/* ── p) 空闲 worker 不再补跑第二次 L2：单次生成后主题直接落档 ── */
await setMode('normal');
const consolidateReqs = (): number => mock.all().filter(r => String(r.messages[0]?.content ?? '').includes('主题整理')).length;
const srv2 = await start({
  port: 0,
  dbPath: 'data/e2e-test.db', /* open() 是单例，与主档案同库；会话隔离即可 */
  baseUrl: `http://127.0.0.1:${mock.port}/v1`,
  model: 'mock',
  summarize: 'on',
});
const pBefore = consolidateReqs();
await chat2(srv2.port, 'auto-sess', '示例城在哪里设定过的？');
let pTopics = 0;
for (let i = 0; i < 100; i++) {
  pTopics = (db.prepare("SELECT COUNT(*) c FROM topic_links tl JOIN topics t ON t.id = tl.topic_id WHERE t.name = '作者性' AND t.session_id = 'auto-sess'").get() as { c: number }).c;
  if (pTopics > 0) break;
  await new Promise(r => setTimeout(r, 150));
}
check('p 单次生成直接落 L2（无需手动触发）', pTopics > 0, `links=${pTopics}`);
check('p 空闲 worker 没有发第二次整理请求', consolidateReqs() === pBefore, `before=${pBefore} after=${consolidateReqs()}`);
srv2.closeAllConnections();
await srv2.close();

const listUrl = `http://127.0.0.1:${srv.port}/api/sessions`;
const sessionRequest = (method: string, body: unknown) => fetch(listUrl, {
  method, headers: { connection: 'close', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const createTwo = await Promise.all([
  sessionRequest('POST', { title: '档案一', counterpart: 'DEEPSEEK' }).then(r => r.json()),
  sessionRequest('POST', { title: '新对话' }).then(r => r.json()),
]) as { id: string; number: number; counterpart: string }[];
const [first, second] = createTwo;
check('q 并发创建编号 101/102，保存对方', createTwo.map(r => r.number).sort().join(',') === '101,102' && first.counterpart === 'DEEPSEEK');
db.prepare('INSERT INTO sessions (id, title, created_at, archive_parent) VALUES (?, ?, ?, ?)').run('q-alternate', '分支', Date.now(), first.id);
const qUser = addMessage(db, first.id, 'user', 'arkqunique');
const qAnswer = addMessage(db, first.id, 'assistant', '回答');
db.prepare('UPDATE messages SET at = ? WHERE id = ?').run(qUser.at - 3, qAnswer.id);
addMessage(db, 'q-alternate', 'user', 'arkqalt');
const query = (q: string, sessionId?: string) => fetch(`http://127.0.0.1:${srv.port}/api/search?` +
  new URLSearchParams({ q, ...(sessionId ? { sessionId } : {}) }), { headers: { connection: 'close' } }).then(r => r.json()) as Promise<{ id: string; sessionId: string }[]>;
check('q 当前对话包含其他分支，另一对话搜不到', (await query('arkqalt', first.id))[0]?.sessionId === first.id && (await query('arkqalt', second.id)).length === 0);
const recent = await fetch(`http://127.0.0.1:${srv.port}/api/recent?sessionId=${first.id}`, { headers: { connection: 'close' } }).then(r => r.json()) as { id: string }[];
check('q 最近消息按原文顺序，时间范围仍来自原始时间', recent.map(r => r.id).join() === [qUser.id, qAnswer.id].join() &&
  (await fetch(listUrl, { headers: { connection: 'close' } }).then(r => r.json())).find((row: { id: string }) => row.id === first.id)?.firstAt === qUser.at - 3);
/* 个人短词按当前问题匹配，工具再按需读说明。 */
check('默认查档强度及自动整理提示', String(msgs[0].content).includes('查档强度为默认') && String(msgs[0].content).includes('自动在后台整理'));
for (const memoryStrength of [0, 1, 2, 3]) {
  const response = await sessionRequest('PATCH', { id: first.id, memoryStrength });
  check('查档强度保存 ' + memoryStrength, response.ok && (await response.json()).memoryStrength === memoryStrength);
}
check('拒绝越界查档强度', (await sessionRequest('PATCH', { id: first.id, memoryStrength: 4 })).status === 400);
const ptTerm = addPersonalTerm(db, '回声母题测试词', ['回声别名'], '用法说明：仅用于写作线索归属');
await chat(first.id, 'arkqpt 回声别名');
const ptReq = mock.all().filter(r => r.tools?.length).at(-1);
check('超高档提示传入模型', String(ptReq?.messages[0].content).includes('查档强度为超高'));
const ptMsg = String((ptReq?.messages ?? []).find((m: { role: string; content?: string }) => m.role === 'system' && String(m.content).includes('<recall>'))?.content ?? '');
check('q 只注入问题匹配的个人词名，按别名可匹配',
  ptMsg.includes('<personal_terms>') && ptMsg.includes('回声母题测试词') &&
  !ptMsg.includes(ptTerm.id) && !ptMsg.includes(spTerm.name) &&
  !ptMsg.includes('用法说明：仅用于写作线索归属'), ptMsg.slice(-240));
const ptTopic = upsertTopic(db, '个人词展开主题', [], '个人词 read_topic 展开测试', first.id);
linkTopicLabel(db, ptTopic.id, 'personal', ptTerm.id, 2, '');
const ptRead = JSON.parse(execTool(db, 'read_topic', { id: ptTopic.id })) as { personalTags: { id: string; usage: string; weight: number }[] };
check('q read_topic 按需返回个人词 usage 与权重',
  ptRead.personalTags[0]?.id === ptTerm.id && ptRead.personalTags[0]?.usage === '用法说明：仅用于写作线索归属' &&
  ptRead.personalTags[0]?.weight === 2, JSON.stringify(ptRead.personalTags));
const ptEdit = await fetch(`http://127.0.0.1:${srv.port}/api/personal-terms/${ptTerm.id}`, {
  method: 'PATCH', headers: { 'content-type': 'application/json', connection: 'close' },
  body: JSON.stringify({ usage: '修改后的写作线索说明' }),
});
check('q 个人词简介可改写并在档案工具读回',
  ptEdit.ok && JSON.parse(execTool(db, 'read_personal_tag', { tag: '回声别名' })).usage === '修改后的写作线索说明');
await sessionRequest('PATCH', { id: first.id, searchable: false });
check('q 关闭搜索后，主线和分支均从所有档案搜索排除', (await query('arkqunique')).length === 0 && (await query('arkqalt')).length === 0 &&
  execTool(db, 'read_message', { id: qUser.id }, second.id) === 'message not found');
const offBefore = mock.all().length;
const offChat = await chat(first.id, 'arkqpt-off 回声别名');
const offReq = mock.all().slice(offBefore).find(r => {
  const last = r.messages.at(-1);
  return last?.role === 'user' && last.content === 'arkqpt-off 回声别名';
});
check('关闭查档不引导调用，关闭参与不承诺整理', String(offReq?.messages[0].content).includes('未开启自动整理') &&
  !String(offReq?.messages[0].content).includes('查档强度为'));
check('q 关闭档案检索的会话不注入个人短词', !!offChat.done && !!offReq && !offReq.tools?.length &&
  !offReq.messages.some(m => String(m.content).includes('<personal_terms>')));
await sessionRequest('PATCH', { id: first.id, searchable: true });
check('重新勾选保留查档档位', (await (await sessionRequest('PATCH', { id: first.id, memorySearch: true })).json()).memoryStrength === 3);
check('q 重新开启后可搜回原文', (await query('arkqunique'))[0]?.id === qUser.id);

const datedRows = ['2026-04-13T23:59:59.999+08:00', '2026-04-14T00:00:00+08:00', '2026-04-16T23:59:59.999+08:00', '2026-04-17T00:00:00+08:00']
  .map((when, i) => {
    const msg = addMessage(db, first.id, 'user', `beijingtest ${i}`);
    db.prepare('UPDATE messages SET at = ? WHERE id = ?').run(Date.parse(when), msg.id);
    return msg.id;
  });
addRoundSummary(db, first.id, { text: 'beijingtest L1', keywords: ['分层测试词'], sourceIds: [datedRows[1]], srcAt: Date.parse('2026-04-14T00:00:00+08:00') });
const matchTopic = upsertTopic(db, 'beijingtest L2', ['隐藏别名测试'], '', first.id);
linkTopic(db, matchTopic.id, 'l0', datedRows[2], '', '');
const chipNode = listClassicNodes(db)[0].id;
linkTopicLabel(db, matchTopic.id, 'classic', chipNode, 2, '');
const archiveGet = async (path: string) => (await fetch(`http://127.0.0.1:${srv.port}/api/${path}`,
  { headers: { connection: 'close' } })).json() as Promise<{ id: string; kind: string; key: string }[]>;
for (const layer of ['l0', 'l1', 'l2']) {
  const chips = await archiveGet('keywords?layer=' + layer);
  check('分层列表 ' + layer, !chips.some(c => c.key === '隐藏别名测试') &&
    chips.some(c => c.key === '分层测试词') === (layer === 'l1') &&
    chips.some(c => c.key === 'beijingtest L2') === (layer === 'l2'));
  const args = layer === 'l1' ? { chip: 'keyword', key: '分层测试词' } : { chip: 'classic', key: chipNode };
  const hits = await archiveGet('search?' + new URLSearchParams({ layer, sessionId: first.id, ...args }));
  check('点选后留在 ' + layer, hits.length === 1 && hits[0].kind === (layer === 'l0' ? 'm' : layer === 'l1' ? 's' : 't'));
}
check('仍可搜索主题别名', (await archiveGet('search?layer=l2&q=隐藏别名测试')).some(h => h.id === matchTopic.id));
const dateSearch = (layer: string, q = '') => fetch(`http://127.0.0.1:${srv.port}/api/search?` +
  new URLSearchParams({ q, layer, from: '2026-04-14', to: '2026-04-16', sessionId: first.id }),
{ headers: { connection: 'close' } }).then(r => r.json()) as Promise<{ id: string; kind: string }[]>;
check('r L0 日期区间含北京时间的两个边界日', (await dateSearch('l0')).map(r => r.id).join() === [datedRows[2], datedRows[1]].join());
check('r L1 按原文日期过滤，L2 按证据日期过滤', (await dateSearch('l1', 'beijingtest'))[0]?.kind === 's' && (await dateSearch('l2'))[0]?.id === matchTopic.id);
const toolSearch = (name: string, args: Record<string, unknown>, from = second.id) =>
  JSON.parse(execTool(db, name, args, from)) as { results: { id: string; kind: string; speaker?: string; snippet: string }[]; next_offset: number | null };
check('r AI 的中文单日查询及 L1/L2 独立工具', toolSearch('search_history', { query: '2026年4月14日', current_only: true }, first.id).results[0]?.id === datedRows[1] &&
  toolSearch('search_summaries', { date_from: '2026-04-14', date_to: '2026-04-14' }).results[0]?.kind === 's' &&
  toolSearch('search_topics', { query: 'beijingtest' }).results[0]?.id === matchTopic.id);
check('r 中文日期范围可以省略第二个日期的月份', toolSearch('search_history',
  { query: '2026年4月14日至16日', current_only: true }, first.id).results.map(row => row.id).join() === [datedRows[2], datedRows[1]].join());
check('r 省略年份采用北京时间所在的年份', archiveQuery('4月14日', '', '', Date.parse('2025-12-31T16:00:00Z')).from === Date.parse('2026-04-14T00:00:00+08:00'));
await sessionRequest('PATCH', { id: first.id, searchable: false });
check('r 搜索开关同时覆盖 L0/L1/L2', (await Promise.all(['l0', 'l1', 'l2'].map(layer => dateSearch(layer)))).every(hits => hits.length === 0));

await sessionRequest('PATCH', { id: first.id, searchable: true });
const deepseek = addMessage(db, first.id, 'assistant', '归属测试：归航的原话属于 DeepSeek。', { source: 'deepseek-web' });
const importedBranch = addMessage(db, 'q-alternate', 'assistant', '归属测试：另一分支。', { source: 'deepseek-web' });
const local = addMessage(db, first.id, 'assistant', '归属测试：后来在同一对话里生成。', { meta: { author: 'another-qwen-model' } });
const authorOf = (id: string) => JSON.parse(execTool(db, 'read_message', { id }, second.id));
check('s DeepSeek 主线和分支继承同一对话，归属来自原文', [deepseek.id, importedBranch.id].every(id => {
  const result = authorOf(id);
  return result.speaker === 'DeepSeek' && result.conversation.number === first.number && result.role === 'assistant';
}));
check('s 同一档案里的本地续聊用生成模型署名', authorOf(local.id).speaker === 'another-qwen-model');
const authorSearch = toolSearch('search_history', { query: '归属测试', role: 'assistant' }).results;
check('s 原文搜索结果可直接识别来源助手', authorSearch.some(hit => hit.id === deepseek.id && hit.speaker === 'DeepSeek'));
const quoted = await chat(first.id, `这条引用是谁说的？[m:${deepseek.id}]`);
const request = mock.all().findLast(item => item.messages.at(-1)?.content?.includes('这条引用是谁说的？'));
check('s 外部历史消息作为有作者的档案引用进入上下文', !!quoted.done &&
  request?.messages.some(m => m.role === 'user' && m.content?.includes('Quoted archive record') && m.content?.includes('"speaker":"DeepSeek"')) === true &&
  request?.messages.some(m => m.role === 'system' && m.content?.includes('<citation_sources>') && m.content?.includes(deepseek.id)) === true);

const buried = addMessage(db, first.id, 'assistant', '穿过城外的长路。'.repeat(520) + '在山谷听到回声证据。', { source: 'deepseek-web' });
for (let i = 0; i < 12; i++) addMessage(db, second.id, 'user', `第 ${i} 次提到：` + '回声证据 '.repeat(8));
check('t 旧相对分数门槛会漏掉长原文', !search(db, '回声证据', 50, 0.5).some(hit => hit.id === buried.id));
const firstPage = toolSearch('search_history', { query: '回声证据', limit: 8, role: 'any' });
const secondPage = toolSearch('search_history', { query: '回声证据', limit: 8, offset: firstPage.next_offset, role: 'any' });
check('t 全词命中绕过截断，按下一页取回长原文',
  firstPage.next_offset === 8 && secondPage.next_offset === null && secondPage.results.some(h => h.id === buried.id && h.snippet.includes('山谷听到回声证据')));
check('t 默认只搜用户原话，助手的长原文需要显式选择',
  !toolSearch('search_history', { query: '回声证据' }).results.some(h => h.id === buried.id) &&
  toolSearch('search_history', { query: '回声证据', role: 'assistant' }).results.some(h => h.id === buried.id));
check('t 可按对话编号、对方大小写不敏感地查回长原文', toolSearch('search_history', { query: '回声证据', conversation_number: first.number, role: 'assistant' }).results[0]?.id === buried.id &&
  toolSearch('search_history', { query: '回声证据', counterpart: 'deepseek', role: 'assistant' }).results[0]?.id === buried.id);
check('t 侧栏内联范围语法可组合关键词或日期', (await query(`对话id=${first.number} 回声证据`)).some(hit => hit.id === buried.id) &&
  (await query('对方=DeEpSeEk 2026年4月14日'))[0]?.id === datedRows[1]);
check('t L1/L2 可按对方或编号筛选', toolSearch('search_summaries', { query: 'beijingtest', counterpart: 'deepseek' }).results.length === 1 &&
  toolSearch('search_topics', { conversation_number: first.number, counterpart: 'deepseek' }).results.some(h => h.id === matchTopic.id));

/* ── u) 分类修正：种子归属、老库迁移可反复、search_topics 分类范围（docs/gpt/classification-fix-and-rerun.md） ── */
/* 新库种子归属：通用基础词表（docs/gpt/basic-classification-seed.json）全部为经典；
   「写作母题 → 回声与延续」归个人分类，不进通用库。 */
const uClassic = listClassicNodes(db, 'classic');
const uPersonalNodes = listClassicNodes(db, 'personal');
check('u 新库种子归属：通用库 57 个经典节点，回声与延续归个人',
  uClassic.length === 57 &&
  uClassic.some(n => n.id === 'philosophy/personal-identity' && n.path === '哲学 → 人格同一性') &&
  !uClassic.some(n => n.id === 'writing/echo-continuation') &&
  uPersonalNodes.length === 1 && uPersonalNodes[0].id === 'writing/echo-continuation');
check('u 个人分类节点按 ID/路径解析为个人标签，不另建词',
  resolvePersonalTerm(db, 'writing/echo-continuation') === 'writing/echo-continuation' &&
  resolvePersonalTerm(db, '写作母题 → 回声与延续') === 'writing/echo-continuation' &&
  resolvePersonalTerm(db, '不存在') === null);

/* 老库迁移：旧表无 kind 列、预置项误列为经典、挂接 label_kind=classic；可反复运行，同键碰撞幂等。 */
const legacyFile = join(process.cwd(), 'data', 'e2e-legacy.db');
rmSync(legacyFile, { force: true });
const legacy = new DatabaseSync(legacyFile);
legacy.exec('CREATE TABLE classic_nodes (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)');
legacy.exec(`CREATE TABLE topic_labels (topic_id TEXT NOT NULL, label_kind TEXT NOT NULL, label_id TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, label_kind, label_id, src))`);
legacy.exec("INSERT INTO classic_nodes VALUES ('philosophy/personal-identity', '哲学 → 人格同一性', 1)");
legacy.exec("INSERT INTO classic_nodes VALUES ('writing/echo-continuation', '写作母题 → 回声与延续', 1)");
legacy.exec("INSERT INTO topic_labels VALUES ('t-legacy', 'classic', 'writing/echo-continuation', 2, 's-legacy', 1)");
legacy.exec("INSERT INTO topic_labels VALUES ('t-legacy', 'classic', 'philosophy/personal-identity', 3, 's-legacy', 1)");
/* 同键碰撞：同一 (topic, label, src) 同时存在 personal 与 classic 两行，迁移不得撞主键。 */
legacy.exec("INSERT INTO topic_labels VALUES ('t-collide', 'personal', 'writing/echo-continuation', 3, 's-x', 2)");
legacy.exec("INSERT INTO topic_labels VALUES ('t-collide', 'classic', 'writing/echo-continuation', 1, 's-x', 2)");
fixClassificationSeed(legacy);
fixClassificationSeed(legacy); /* 反复运行结果不变 */
const legacyNodes = legacy.prepare('SELECT id, kind FROM classic_nodes ORDER BY id').all() as { id: string; kind: string }[];
const legacyLabels = legacy.prepare('SELECT topic_id, label_kind, label_id, weight, src FROM topic_labels ORDER BY topic_id, label_id').all() as
  { topic_id: string; label_kind: string; label_id: string; weight: number; src: string }[];
check('u 老库迁移：仅误列预置项归个人，挂接权重与来源原样保留',
  legacyNodes.find(n => n.id === 'writing/echo-continuation')?.kind === 'personal' &&
  legacyNodes.find(n => n.id === 'philosophy/personal-identity')?.kind === 'classic' &&
  legacyLabels.some(l => l.topic_id === 't-legacy' && l.label_id === 'writing/echo-continuation' &&
    l.label_kind === 'personal' && l.weight === 2 && l.src === 's-legacy') &&
  legacyLabels.some(l => l.topic_id === 't-legacy' && l.label_id === 'philosophy/personal-identity' &&
    l.label_kind === 'classic' && l.weight === 3 && l.src === 's-legacy'));
check('u 同键碰撞幂等：迁移后只剩一条个人挂接，保留 classic 行的权重与来源',
  legacyLabels.filter(l => l.topic_id === 't-collide').length === 1 &&
  legacyLabels.find(l => l.topic_id === 't-collide')?.label_kind === 'personal' &&
  legacyLabels.find(l => l.topic_id === 't-collide')?.weight === 1 &&
  legacyLabels.find(l => l.topic_id === 't-collide')?.src === 's-x');
legacy.close();
rmSync(legacyFile, { force: true });

/* 父含子、多选任一命中：expandNodeSelection 与 searchTopics 分类范围。 */
const uPhil = expandNodeSelection(db, ['哲学']);
check('u 父方向展开含子节点',
  uPhil.length === 5 && uPhil.includes('philosophy') &&
  uPhil.includes('philosophy/personal-identity') && uPhil.includes('philosophy/ethics') &&
  expandNodeSelection(db, ['哲学 → 人格同一性']).join() === 'philosophy/personal-identity' &&
  expandNodeSelection(db, ['philosophy/personal-identity']).join() === 'philosophy/personal-identity');
check('u 多选展开取并集，无命中返回空',
  expandNodeSelection(db, ['哲学', '写作母题']).length === 6 &&
  expandNodeSelection(db, ['哲学', '写作母题']).includes('writing/echo-continuation') &&
  expandNodeSelection(db, ['文化与艺术 → 文学', '哲学']).includes('culture/literature/literary-translation') &&
  expandNodeSelection(db, ['不存在']).length === 0);
/* 建两个分类挂接不同的主题做范围测试（可检索会话 e2e 内）。 */
const uTopicA = upsertTopic(db, '分类测试甲：人格同一性', [], '分类范围测试', 'e2e');
const uTopicB = upsertTopic(db, '分类测试乙：回声写作', [], '分类范围测试', 'e2e');
const uMsgA = addMessage(db, 'e2e', 'user', '分类范围测试原话甲');
const uMsgB = addMessage(db, 'e2e', 'user', '分类范围测试原话乙');
linkTopic(db, uTopicA.id, 'l0', uMsgA.id, '', uMsgA.id);
linkTopic(db, uTopicB.id, 'l0', uMsgB.id, '', uMsgB.id);
linkTopicLabel(db, uTopicA.id, 'classic', 'philosophy/personal-identity', 2, uMsgA.id);
linkTopicLabel(db, uTopicB.id, 'personal', 'writing/echo-continuation', 3, uMsgB.id);
linkTopicLabel(db, uTopicB.id, 'personal', 'writing/echo-continuation', 1, uMsgA.id);
const uSearch = (opts: Parameters<typeof searchTopics>[4]) => searchTopics(db, '', 100, 0, opts).map(h => h.id);
check('u category=classic 只回经典挂接主题',
  uSearch({ category: 'classic' }).includes(uTopicA.id) && !uSearch({ category: 'classic' }).includes(uTopicB.id));
check('u category=personal 回个人挂接主题（个人分类节点）',
  uSearch({ category: 'personal' }).includes(uTopicB.id) && !uSearch({ category: 'personal' }).includes(uTopicA.id));
check('u 节点筛选：父方向、多选任一命中、无命中为空',
  uSearch({ nodeIds: expandNodeSelection(db, ['哲学']) }).includes(uTopicA.id) &&
  uSearch({ nodeIds: expandNodeSelection(db, ['写作母题']) }).includes(uTopicB.id) &&
  uSearch({ nodeIds: expandNodeSelection(db, ['哲学', '写作母题']) }).includes(uTopicA.id) &&
  uSearch({ nodeIds: expandNodeSelection(db, ['哲学', '写作母题']) }).includes(uTopicB.id) &&
  uSearch({ nodeIds: expandNodeSelection(db, ['不存在']) }).length === 0);
const uFuture = Date.parse('2027-01-01T00:00:00+08:00');
check('u 分类与日期叠加：范围外证据的主题不返回',
  !uSearch({ category: 'classic', from: uFuture, until: uFuture + 86_400_000 }).includes(uTopicA.id) &&
  uSearch({ category: 'classic', from: 0, until: uFuture }).includes(uTopicA.id));
const uLabelHit = searchTopics(db, '', 100, 0, { sessionId: 'e2e', category: 'personal' }).find(h => h.id === uTopicB.id);
check('u 命中带标签展示数据（个人分类节点显示路径）',
  !!uLabelHit && uLabelHit.labels.length === 1 && uLabelHit.labels.some(l => l.kind === 'personal' && l.id === 'writing/echo-continuation' &&
    l.name === '写作母题 → 回声与延续' && l.weight === 3));
/* 工具层：分类与对话编号叠加、仅分类条件可浏览、非法 category 报错。 */
const uTool = JSON.parse(execTool(db, 'search_topics', { category: 'personal', conversation_number: first.number }));
check('u 工具层：分类与对话编号叠加（非该会话主题不返回）',
  !uTool.error && !uTool.results.some((h: { id: string }) => h.id === uTopicB.id));
const uBrowse = JSON.parse(execTool(db, 'search_topics', { nodes: ['哲学'] }));
check('u 工具层：仅分类条件也允许浏览', !uBrowse.error && uBrowse.results.some((h: { id: string }) => h.id === uTopicA.id));
check('u 工具层：非法 category 报错', JSON.parse(execTool(db, 'search_topics', { category: 'bogus' })).error !== undefined);

/* ── v) 通用分类基础词表：老库幂等补种、重复初始化、文学→翻译分支与父类展开（docs/gpt/classification-seed.json） ── */
/* 老库：classic_nodes 无 kind/parent_id 列、仅一个经典节点与一条挂接；补种应补齐通用树且不动已有。
   open() 是单例，这里与 u 老库迁移同样直接跑迁移函数（open 内部调用链一致：fixClassificationSeed → seedClassicTree）。 */
const seedFile = join(process.cwd(), 'data', 'e2e-seed.db');
rmSync(seedFile, { force: true });
const vLegacy = new DatabaseSync(seedFile);
vLegacy.exec('CREATE TABLE classic_nodes (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)');
vLegacy.exec(`CREATE TABLE topic_labels (topic_id TEXT NOT NULL, label_kind TEXT NOT NULL, label_id TEXT NOT NULL,
  weight INTEGER NOT NULL DEFAULT 1, src TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, label_kind, label_id, src))`);
vLegacy.exec("INSERT INTO classic_nodes VALUES ('philosophy/personal-identity', '哲学 → 人格同一性', 1)");
vLegacy.exec("INSERT INTO topic_labels VALUES ('t-seed', 'classic', 'philosophy/personal-identity', 3, 's-seed', 1)");
fixClassificationSeed(vLegacy);
const vAdded1 = seedClassicTree(vLegacy);
const vAdded2 = seedClassicTree(vLegacy); /* 重复初始化：不再新增，结果不变 */
const vNodes = listClassicNodes(vLegacy, 'classic');
const vKept = vLegacy.prepare('SELECT label_kind, weight, src FROM topic_labels WHERE topic_id = ?').get('t-seed') as
  { label_kind: string; weight: number; src: string } | undefined;
check('v 老库补种：通用树 57 节点，已有节点保留原路径/挂接/权重/来源',
  vAdded1 === 56 && vAdded2 === 0 &&
  vNodes.length === 57 &&
  vNodes.some(n => n.id === 'philosophy/personal-identity' && n.path === '哲学 → 人格同一性' && n.parentId === 'philosophy') &&
  listClassicNodes(vLegacy, 'personal').length === 0 && /* 个人示例不进通用库 */
  !!vKept && vKept.label_kind === 'classic' && vKept.weight === 3 && vKept.src === 's-seed');
check('v 重复初始化幂等：第二次补种后节点数与 ID 不变',
  listClassicNodes(vLegacy, 'classic').length === 57 &&
  listClassicNodes(vLegacy, 'classic').map(n => n.id).sort().join() === vNodes.map(n => n.id).sort().join());
check('v 文学→翻译分支与父类展开',
  vNodes.some(n => n.id === 'culture/literature/literary-translation/editions' &&
    n.path === '文化与艺术 → 文学 → 文学翻译 → 译本比较') &&
  expandNodeSelection(vLegacy, ['文化与艺术 → 文学']).includes('culture/literature/literary-translation') &&
  expandNodeSelection(vLegacy, ['文化与艺术 → 文学 → 文学翻译']).includes('culture/literature/literary-translation/editions') &&
  expandNodeSelection(vLegacy, ['文化与艺术']).includes('culture/literature/fiction') &&
  expandNodeSelection(vLegacy, ['哲学']).includes('philosophy/personal-identity')); /* 父类搜索范围含原有节点 */
vLegacy.close();
rmSync(seedFile, { force: true });

{
  const sid = 'window-test';
  for (let i = 0; i < 12; i++) addMessage(db, sid, i % 2 ? 'assistant' : 'user', String(i));
  const center = addMessage(db, sid, 'user', '中心');
  addMessage(db, sid, 'assistant', '工具', { kind: 'tool_call' });
  addMessage(db, sid, 'assistant', '中断', { status: 'interrupted' });
  addMessage(db, 'other-window', 'user', '其他分支');
  const answer = addMessage(db, sid, 'assistant', '回复', { meta: { author: '测试模型' } });
  const next = addMessage(db, sid, 'user', '修正');
  db.prepare('UPDATE messages SET at = 1000 WHERE session_id IN (?, ?)').run(sid, 'other-window');
  const read = (args: Record<string, unknown>) => JSON.parse(execTool(db, 'read_message', { id: 'm:' + center.id, ...args }));
  const users = read({ before: 2, after: 2 });
  check('窗口只计用户原话，助手锚点仍可直接读', users.before.map((m: {content: string}) => m.content).join(',') === '8,10' &&
    users.after.length === 1 && users.after[0].id === next.id && read({ id: answer.id, before: 1 }).id === answer.id);
  const around = read({ before: 2, after: 3, following_user: 1, include_assistant: true });
  check('窗口按同毫秒写入顺序跨轮读取，跳过其他分支、工具和中断', around.id === center.id &&
    around.before.map((m: {content: string}) => m.content).join(',') === '10,11' &&
    around.after.length === 2 && around.after[0].id === answer.id && around.after[0].speaker === '测试模型' &&
    around.after[1].id === next.id && around.following_user[0].id === next.id);
  check('窗口默认关闭、单边上限、末尾空数组', !('before' in read({})) && !('after' in read({})) &&
    read({ before: 99, include_assistant: true }).before.length === 10 && read({ id: next.id, after: 1 }).after.length === 0);
}

console.log(ok ? 'ALL PASS' : 'HAS FAIL');
process.exitCode = ok ? 0 : 1;
srv.closeAllConnections();
mock.closeAllConnections();
await srv.close();
await mock.close();
