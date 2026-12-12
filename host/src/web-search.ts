import { load } from 'cheerio';
import { parseBaiduSearchResults } from 'open-websearch/build/engines/baidu/baidu.js';
import { parseBingSearchResults } from 'open-websearch/build/engines/bing/parser.js';
import { searchCsdn } from 'open-websearch/build/engines/csdn/csdn.js';
import { fetchWebContent } from 'open-websearch/build/engines/web/fetchWebContent.js';
import type { ToolSpec } from './llm.ts';

export const WEB_TOOLS: ToolSpec[] = [
  { type: 'function', function: {
    name: 'web_search', description: 'Search Baidu and Bing with 360 Search fallback. Preserve exact book titles in 《》 or quotes. For weak results retry with just the title and author.',
    parameters: { type: 'object', required: ['query'], properties: {
      query: { type: 'string', maxLength: 200 },
      technical: { type: 'boolean', description: 'Also search CSDN for technical questions.' },
    } },
  } },
  { type: 'function', function: {
    name: 'web_read', description: 'Read a page by numeric result id from web_search in this turn.',
    parameters: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
  } },
];

function clean(text = '') {
  return text.replace(/<\/?em>/gi, '').replace(/\s+/g, ' ').trim();
}

const adLabel = /^(?:广告|推广|商业推广|付费推广|赞助(?:内容)?|广告推广|ad|sponsored|advertisement)$/i;
const markedAd = /^(?:[【\[](?:广告|推广|商业推广|赞助|sponsored|ad)[】\]]|(?:广告|商业推广|付费推广|sponsored|ad)\s*[·|｜:：])|[|｜·]\s*(?:广告|商业推广|赞助|sponsored)$/i;

function allowed(url: string, title: string, source = '') {
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  const host = target.hostname.replace(/\.$/, '');
  return ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password
    && !/(^|\.)(baidu\.com\/baidu\.php|bing\.com\/aclick|so\.com\/(?:aclick|adclick))(?:\/|$)/i.test(host + target.pathname)
    && !/(^|\.)(eclick\.baidu\.com|cpro\.baidu\.com|click\.union\.360\.cn|adclick\.g\.doubleclick\.net|googleadservices\.com)$/i.test(host)
    && !['gclid', 'msclkid', 'bd_vid', 'qhclickid'].some(key => target.searchParams.has(key))
    && !/^(?:cpc|ppc|paidsearch|paid_search|display)$/i.test(target.searchParams.get('utm_medium') ?? '')
    && !adLabel.test(source) && !markedAd.test(title)
    && !/(^|\.)(wenku|easylearn|jiaoyu|edu|tiku)\.baidu\.com\.?$/i.test(target.hostname)
    && !/^百度(文库|教育)$/.test(source)
    && !/(^|[-_—|｜·])\s*百度(文库|教育)$/.test(title);
}

async function bounded<T>(request: Promise<T>, signal: AbortSignal, ms: number): Promise<T> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  let stop: () => void;
  const timeout = new Promise<never>((_, reject) => {
    stop = () => reject(deadline.reason);
    deadline.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([request, timeout]); }
  finally { deadline.removeEventListener('abort', stop!); }
}

type Hit = { title: string; source?: string; description?: string; url: string; engine: string };

type Engine = 'baidu' | 'bing' | '360';
const endpoints = {
  baidu: 'https://www.baidu.com/s?ie=utf-8&tn=88093251_62_hao_pg',
  bing: 'https://cn.bing.com/search?setlang=zh-CN&ensearch=0&first=1',
  '360': 'https://www.so.com/s',
};

async function searchPage(engine: Engine, query: string, signal: AbortSignal): Promise<Hit[]> {
  const url = new URL(endpoints[engine]);
  url.searchParams.set(engine === 'baidu' ? 'wd' : 'q', query);
  const options: RequestInit = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5500)]),
    redirect: 'manual',
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36' },
  };
  let response = await fetch(url, options);
  const location = response.headers.get('location');
  if (engine === 'bing' && response.status >= 300 && response.status < 400 && location) {
    const next = new URL(location, url);
    if (['https://www.bing.com', 'https://cn.bing.com'].includes(next.origin) && next.pathname === '/search') {
      await response.body?.cancel();
      response = await fetch(next, options);
    }
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(engine + ' 搜索不可用');
  }
  return parseSearchPage(engine, await response.text());
}

// Remove paid cards before the engine parsers discard their labels and tracking links.
export function parseSearchPage(engine: Engine, html: string): Hit[] {
  const $ = load(html);
  const cards = { baidu: '#content_left > *', bing: '#b_results > li, #b_topw > li, .b_algo, .b_ans', '360': 'li.res-list' };
  const ads = '.b_ad, .b_adlabel, .ec-tuiguang, .ec-tuiguang-tip, .ad-label, .ad-tag, [data-adid], [data-ad-id], [data-tuiguang], [data-result-type="ad"], [aria-label="广告"], [aria-label="Sponsored"]';
  for (const item of $(cards[engine]).toArray()) {
    const card = $(item);
    const label = card.find('span, em, i, small, b, a').toArray().some(el =>
      !$(el).closest('h2, h3, .res-desc, .res-rich, .b_caption, .cos-row').length && adLabel.test(clean($(el).text())));
    const link = card.find('h2 a, h3 a, .b_title a').first().attr('href');
    const target = link && URL.parse(link, endpoints[engine]);
    if (label || card.is(ads) || card.find(ads).length || (target && !allowed(target.href, ''))) {
      card.remove();
    }
  }
  if (engine === 'baidu') return parseBaiduSearchResults($.html());
  if (engine === 'bing') return parseBingSearchResults($.html(), 10);
  const hits: Hit[] = [];
  for (const item of $('li.res-list').toArray()) {
    const card = $(item);
    const link = card.find('h3 a').first();
    const href = link.attr('data-mdurl') || link.attr('href');
    if (!href || !URL.canParse(href) || /^(www|ai)\.so\.com$/.test(new URL(href).hostname)) continue;
    hits.push({ engine: '360', title: link.text(), url: href, source: new URL(href).hostname,
      description: card.find('.res-desc, .res-rich').first().text() });
  }
  return hits;
}

// Bing can echo the full query but return a dictionary page for just its first word.
function terms(text: string) {
  const tokens = text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{N}]--\p{Script=Han}]+/gv) ?? [];
  return new Set(tokens.flatMap(token => {
    if (!/^\p{Script=Han}/u.test(token)) return [token];
    const chars = Array.from(token);
    return chars.length < 2 ? [] : chars.slice(1).map((ch, i) => chars[i] + ch);
  }));
}

function sourceWeight(url: string, title: string, snippet: string, source: string) {
  const host = new URL(url).hostname;
  const sales = /免费咨询|在线咨询|立即抢购|立即询价|限时优惠|招商加盟|厂家直销|全国热线|点击咨询|立即预约|元全包|加微信|低至\s*\d|包过|获客引流|定制服务|免费获取报价|买\d+送\d+|营销目标达成/;
  const parts = title.split(/[|｜_,，、]/).map(s => s.trim()).filter(Boolean);
  const stuffing = parts.length >= 3 && parts.some(p => p.length >= 4 && parts.filter(s => s.includes(p.slice(0, 4))).length >= 3);
  if (sales.test(title + ' ' + snippet) || stuffing) return -6;
  if (/(^|\.)(docin\.com|doc88\.com|360doc\.com|baijiahao\.baidu\.com|zupu\.cn|wenku\.so\.com)$/.test(host)) return -3;
  if (/(^|\.)(gov(\.cn)?|edu(\.cn)?|ac\.cn|wikisource\.org|arxiv\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov)$/.test(host)) return 3;
  if (/^(docs|developer|developers)\./.test(host) || /出版社$|官方网站$/.test(source)) return 2;
  if (/(^|\.)(github\.com|stackoverflow\.com|book\.douban\.com|zhihu\.com|juejin\.cn|blog\.csdn\.net)$/.test(host)) return 1;
  return 0;
}

function queryFocus(query: string) {
  const phrase = query.match(/《([^》]+)》|["“]([^"”]+)["”]/);
  const focus = phrase?.[1] || phrase?.[2] || query;
  const keywords = terms(focus);
  if (keywords.size > 2) {
    for (const word of ['the', 'and', 'of', 'in', 'a', 'an', 'to', 'his', 'her', 'for']) keywords.delete(word);
  }
  return { focus, keywords, phrase };
}

export function rankHits(query: string, groups: Hit[][]) {
  const { focus, keywords, phrase } = queryFocus(query);
  const chunks = focus.toLowerCase().match(/\p{Script=Han}{2,}|[a-z0-9]{3,}/gu) ?? [];
  const ranked = [];
  for (const hit of groups.flat()) {
    const title = clean(hit.title);
    const source = clean(hit.source);
    if (!title || !allowed(hit.url, title, source)) continue;
    const snippet = clean(hit.description).slice(0, 300);
    if (markedAd.test(snippet)) continue;
    if (!/视频|video/i.test(query) && /短视频大全|相关视频\).*在线观看|视频搜索/.test(title)) continue;
    const headline = terms(title);
    const summary = terms(snippet);
    let score = 0;
    let matches = 0;
    for (const word of keywords) {
      if (!headline.has(word) && !summary.has(word)) continue;
      matches++;
      score += headline.has(word) ? 2 : 1;
    }
    const text = (title + ' ' + snippet).toLowerCase();
    const exact = text.includes(focus.toLowerCase());
    const minimum = phrase ? Math.ceil(keywords.size * 0.7) : Math.min(4, Math.ceil(keywords.size * 0.4));
    if (!exact && (!matches || matches < minimum)) continue;
    if (!exact && keywords.size === 2 && matches === 1 && chunks.length >= 2) continue;
    if (!exact && /汉语汉字|字典解释|英语单词|英汉词典|汉典|dictionary/i.test(title) && matches < keywords.size && !/词典|字典|字义|释义|翻译|dictionary/i.test(query)) continue;
    for (const chunk of chunks) {
      if (title.toLowerCase().includes(chunk)) score += 2;
    }
    if (title.toLowerCase().includes(focus.toLowerCase())) score += 5;
    score += sourceWeight(hit.url, title, snippet, source);
    ranked.push({ title, source, engine: hit.engine, url: hit.url, snippet, score });
  }
  const seen = new Set<string>();
  return ranked.sort((a, b) => b.score - a.score).filter(hit => {
    if (seen.has(hit.title) || seen.has(hit.url)) return false;
    seen.add(hit.title);
    seen.add(hit.url);
    return true;
  });
}

export function createWebLookup() {
  // Only URLs selected from this turn's search results can be fetched.
  const pages: { url: string; query: string }[] = [];
  return async (name: string, args: Record<string, unknown>, signal: AbortSignal) => {
    if (signal.aborted) return JSON.stringify({ error: '已停止联网' });
    if (name === 'web_read') {
      const selected = pages[Number(args.id) - 1];
      if (!selected) return JSON.stringify({ error: '请使用本轮联网搜索返回的 id' });
      try {
        const page = await bounded(fetchWebContent(selected.url, 12000, { renderMode: 'request' }), signal, 10000);
        if (!allowed(page.finalUrl, clean(page.title)) || /�{3}/.test(page.content)) {
          return JSON.stringify({ error: '网页已过滤或编码异常，请换来源' });
        }
        // Short extracts sometimes contain only a site's unrelated recommendations.
        if (page.content.length < 600) {
          const { keywords } = queryFocus(selected.query);
          const body = terms(page.content);
          if (keywords.size && ![...keywords].some(word => body.has(word))) {
            return JSON.stringify({ error: '提取到的片段与搜索词无关，请换来源' });
          }
        }
        return JSON.stringify({ title: page.title, url: page.finalUrl, content: page.content, truncated: page.truncated });
      } catch {
        return JSON.stringify({ error: '网页读取失败，请换来源' });
      }
    }
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > 200) return JSON.stringify({ error: '请提供 1 至 200 字的关键词' });
    const requests = [searchPage('baidu', query, signal), searchPage('bing', query, signal)];
    if (args.technical === true) requests.push(bounded<Hit[]>(searchCsdn(query, 10), signal, 5500));
    const sets = await Promise.allSettled(requests);
    const groups = sets.map(set => set.status === 'fulfilled' ? set.value : []);
    let ranked = rankHits(query, groups);
    const failures = sets.flatMap((set, i) => set.status === 'rejected' ? [['baidu','bing','csdn'][i]] : []);
    if (!signal.aborted && (failures.length || ranked.length < 4 || ranked[0].score < 4)) {
      try {
        groups.push(await searchPage('360', query, signal));
        ranked = rankHits(query, groups);
      } catch { failures.push('360'); }
    }
    const results = ranked.slice(0, 8).map(({ score, ...hit }) => ({ id: pages.push({ url: hit.url, query }), ...hit }));
    return JSON.stringify({ query, results, failedEngines: failures.length, failures,
      hint: results.length ? undefined : '没有足够相关的结果，请保留完整书名或核心词，精简其他条件后重试。' });
  };
}
