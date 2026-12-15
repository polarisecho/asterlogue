/* 最小 OpenAI 兼容 mock（离线测试用），支持三种模式 + 两种慢速模式：
   - normal：第一轮回一次 search_history 工具调用，见到 tool 结果后回固定答案；
   - fail503：直接回 503，验证上游失败分支；
   - endless-tool：每轮都只回工具调用，验证轮数用尽分支；
   - slow：工具轮后的文本轮先发半截、停 500ms 再继续，验证客户端打断分支；
   - slow-text：第一轮的纯文本就发半截、停 400ms 再继续（审查 #3 漏测场景）。
   整理侧（单次生成规格）：
   - 单次生成请求回固定 JSON：摘要 + 主题（经典/个人挂接带权、证据只给本轮用户原话）；
   - sum-none：真空（{"summary":"","topics":[]}）；sum-topics-none：L1 有意义、主题数组为空；
   - trunc-summary：半截 JSON + finish_reason=length；summary-errors：各种流失败。
   连接关闭后上游立即停发（不再「上游不提前关闭」）。
   另支持 POST /__mode 切换模式，并记录所有请求用于布局断言。 */
import http from 'node:http';

export type MockMode = 'normal' | 'fail503' | 'endless-tool' | 'many-tools' | 'slow' | 'slow-text' | 'sum-none' | 'sum-topics-none' | 'trunc-summary' | 'topics-json' | 'summary-errors';

interface Captured { messages: { role: string; content: string | null }[]; model: string; tools: unknown[] | undefined }

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function startMock(
  port = 0,
  initialMode: MockMode = 'normal',
): Promise<{
  port: number;
  mode: MockMode;
  all: () => Captured[];
  last: () => Captured | null;
  close: () => Promise<void>;
  closeAllConnections: () => void;
}> {
  let mode: MockMode = initialMode;
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk });
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock', context_length: 131072 }] }));
        return;
      }
      if (req.url === '/__mode') {
        const next = (JSON.parse(body || '{}') as { mode?: MockMode }).mode;
        if (next === 'normal' || next === 'fail503' || next === 'endless-tool' || next === 'many-tools' || next === 'slow' || next === 'slow-text' || next === 'sum-none' || next === 'sum-topics-none' || next === 'trunc-summary' || next === 'topics-json' || next === 'summary-errors') mode = next;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode }));
        return;
      }
      const request = JSON.parse(body || '{}') as { messages?: Captured['messages']; model?: string; tools?: unknown[] };
      captured.push({ messages: request.messages ?? [], model: request.model ?? '', tools: request.tools });
      const sys0 = String(request.messages?.[0]?.content ?? '');
      /* 单次生成整理请求的标记（与宿主 SINGLE_PASS_PROMPT 对应；不得与「主题整理」撞车）。 */
      const isSummaryReq = request.messages?.at(-2)?.role === 'system' && String(request.messages.at(-2)?.content).startsWith('只执行单次回合整理');
      /* summary-errors 模式：从 payload 里取本轮用户原话当诊断开关（e2e 用聊天文本指定失败类型）。 */
      const userText = (() => {
        try {
          const p = JSON.parse(String(request.messages?.at(-1)?.content ?? '{}')) as { messages?: { role: string; content: string }[] };
          return p.messages?.find(m => m.role === 'user')?.content ?? '';
        } catch { return ''; }
      })();
      const summaryError = mode === 'summary-errors' && isSummaryReq ? userText : '';
      if (mode === 'fail503' || summaryError === 'http_error') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock service unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (value: unknown): void => res.write(`data: ${JSON.stringify(value)}\n\n`);
      if (sys0.startsWith('只匹配拟新增的个人词')) {
        const body = JSON.parse(String(request.messages?.[1]?.content)) as { topics: {
          proposals: { term: string }[]; existing_terms: { usage: string }[];
        }[] };
        const matches = body.topics.flatMap(group => group.proposals.map(({ term }) =>
          term === '归属署名别写' ? group.existing_terms.findIndex(row => row.usage === '作品归属的另一种署名说法') + 1 : 0));
        send({ choices: [{ delta: { content: JSON.stringify(matches) }, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
        return;
      }
      /* 客户端/宿主断开后停发：审查 #3 要求上游提前关闭 */
      let closed = false;
      res.on('close', () => { closed = true });
      const last = request.messages?.[request.messages.length - 1];
      const wantTool = request.tools?.length && (mode === 'endless-tool' ||
        (mode === 'many-tools' && (request.messages ?? []).filter(m => m.role === 'tool').length < 15) ||
        last?.role !== 'tool');
      void (async () => {
        /* 单次生成整理请求（无工具 + 系统提示含「只执行单次回合整理」）：
           从宿主给的 payload 里取本轮原话 ID、经典节点 ID、已有个人短词，回一个固定
           JSON：摘要 + 一条主题（挂经典节点权重 3、个人标签权重 2、证据只给本轮用户原话）。
           词表为空时提议新个人标签名，覆盖「确有新概念才提议」分支。
           sum-none 回显式空结果（真空），sum-topics-none 回「L1 有意义、主题数组为空」。 */
        const isConsolidateReq = !request.tools?.length && sys0.includes('主题整理');
        if (isConsolidateReq) {
          const payload = JSON.parse(String(request.messages?.[1]?.content ?? '{}')) as
            { summaries: { id: string; source_ids: string }[] };
          const items = (payload.summaries ?? []).map(s => {
            const srcs = JSON.parse(s.source_ids || '[]') as string[];
            /* 证据挂在每个主题下（新格式），只给本轮用户原话，验证宿主按证据挂接、不复制整轮。 */
            return {
              summary: s.id,
              topics: [{ name: '作者性', aliases: ['作者身份', '署名'], gist: '围绕机器写小说署名问题的讨论', evidence: srcs.length ? [srcs[0]] : [] }],
            };
          });
          send({ choices: [{ delta: { content: JSON.stringify(items) } }] });
          send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (isSummaryReq) {
          if (summaryError === 'timeout') return;
          if (summaryError === 'incomplete_stream') { res.end(); return }
          if (summaryError === 'empty' || summaryError === 'invalid_format' || summaryError === 'upstream_error') {
            if (summaryError === 'invalid_format') send({ choices: [{ delta: { content: '{"topics":[]}' } }] });
            if (summaryError === 'upstream_error') send({ error: { message: 'mock upstream failure' } });
            send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
            res.end('data: [DONE]\n\n');
            return;
          }
          if (mode === 'trunc-summary') {
            /* 截断的单次生成输出：半截 JSON + finish_reason=length，宿主不得入库。 */
            send({ choices: [{ delta: { content: '{"summary":"用户询问示例城的设' } }] });
            send({ choices: [{ delta: {}, finish_reason: 'length' }] });
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          if (mode === 'sum-none') {
            /* 真空：明确成功的空结果，宿主记 none、保留 L0 原话。 */
            send({ choices: [{ delta: { content: '{"summary":"","topics":[]}' } }] });
          } else if (mode === 'sum-topics-none') {
            /* L1 有意义而 L2 暂无合适主题：摘要照给，主题数组为空。 */
            send({ choices: [{ delta: { content: '{"summary":"用户询问示例城的设定出处，模型回答并引用原文。","keywords":["故事设定","档案回查"],"topics":[]}' } }] });
          } else {
            const payload = JSON.parse(String(request.messages?.at(-1)?.content ?? '{}')) as {
              messages?: { id: string; role: string; content: string }[];
              classic_nodes?: { id: string }[];
              personal_nodes?: { id: string }[];
              personal_terms?: { name: string; aliases?: string[] }[];
              following_user?: { id: string; content: string }[];
            };
            const userMsg = (payload.messages ?? []).find(m => m.role === 'user');
            const reply = payload.messages?.find(m => m.role === 'assistant' && m.content.includes('山谷里传来的回声'));
            const follow = payload.following_user?.find(m => m.content.includes('我想引用回声这句'));
            const relations = reply && follow ? [
              { message_id: reply.id, quote: '这是从山谷里传来的回声。', act: 'state', form: 'monologue' },
              { message_id: reply.id, quote: '可以把它写成主角的独白。', act: 'suggest' },
              { message_id: follow.id, quote: '我想引用回声这句', act: 'support',
                target_message_id: reply.id, target_quote: '这是从山谷里传来的回声。' },
              { message_id: follow.id, quote: '不存在于原话的引文', act: 'state' },
            ] : undefined;
            const nodeId = payload.classic_nodes?.[0]?.id;
            const personalNode = payload.personal_nodes?.[0];
            const term = payload.personal_terms?.find(t => t.name === '署名归属回归') ?? payload.personal_terms?.[0];
            send({ choices: [{ delta: { content: JSON.stringify({
              summary: '用户询问示例城的设定出处，模型回答并引用原文。',
              keywords: ['故事设定', '档案回查'],
              topics: [{
                name: '作者性', aliases: ['作者身份', '署名'], gist: '围绕机器写小说署名问题的讨论',
                classic: payload.classic_nodes?.some(n => n.id === 'philosophy/personal-identity')
                  ? [{ node: 'philosophy', weight: 3 }, { node: 'philosophy/personal-identity', weight: 3 }]
                  : nodeId ? [{ node: nodeId, weight: 3 }] : [],
                /* 词表已有则按名称或别名复用；没有就提议新短词（宿主负责建词）。
                   个人分类节点存在时一并按 ID 挂接（回归：个人候选进个人标签）。 */
                personal: [
                  ...(term ? [{ term: term.aliases?.[0] ?? term.name, weight: 2,
                    usage: userMsg?.content.includes('署名归属别名') ? '用于作品归属辨析' : undefined }]
                    : [{ term: '署名问题', weight: 2, usage: '讨论作品如何署名时使用' }]),
                  ...(personalNode ? [{ term: personalNode.id, weight: 1 }] : []),
                  ...(['署名甲', '署名乙', '署名丙', '归属署名别写'].filter(name => userMsg?.content.includes(name))
                    .map(name => ({ term: name, weight: 2 }))),
                  { term: '模拟助手自行概括的专词', weight: 2 },
                ],
                evidence: userMsg ? [userMsg.id] : [], relations,
              }],
            }) } }] });
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (request.messages?.some(m => m.role === 'user' && m.content === '示例城在哪里设定过的？')) {
          send({ choices: [{ delta: { reasoning_content: '模拟思考' } }] });
          send({ choices: [{ delta: { reasoning: '片段' } }] });
        }
        if (wantTool) {
          send({
            choices: [{
              delta: {
                tool_calls: [{
                  index: 0,
                  id: 'call_mock_1',
                  type: 'function',
                  function: { name: 'search_history', arguments: JSON.stringify({ query: mode === 'many-tools' ? '示例城 ' + captured.length : '示例城' }) },
                }],
              },
            }],
          });
        } else if (mode === 'slow' || mode === 'slow-text') {
          send({ choices: [{ delta: { content: '半截：' } }] });
          await sleep(mode === 'slow' ? 500 : 400);
          if (closed) return;
          send({ choices: [{ delta: { content: '后面还有。' } }] });
        } else {
          const user = request.messages?.findLast(m => m.role === 'user');
          const pieces = user?.content?.includes('署名归属怎么算')
            ? ['这是从山谷里传来的回声。', '可以把它写成主角的独白。']
            : ['查到了：', '示例城在第 3 天提到过。', ''];
          for (const piece of pieces) send({ choices: [{ delta: { content: piece } }] });
        }
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 20 }, timings: { predicted_per_second: 101.2 } });
        res.write('data: [DONE]\n\n');
        res.end();
      })();
    });
  });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    get mode() { return mode },
    all: () => captured,
    last: () => captured[captured.length - 1] ?? null,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
    closeAllConnections: () => server.closeAllConnections(),
  };
}

/* 直接运行：node mock/mock-openai.ts（固定 18900，对应 config.json 的 baseUrl）。 */
if (process.argv[1]?.endsWith('mock-openai.ts')) {
  const { port } = await startMock(18900);
  console.log(`mock 模型源已启动：http://127.0.0.1:${port}/v1`);
}
