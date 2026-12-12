import assert from 'node:assert/strict';
import { parseSearchPage, rankHits } from '../src/web-search.ts';

for (const engine of ['360', 'baidu', 'bing'] as const) {
  const wrapper = { '360': 'main', baidu: 'content_left', bing: 'b_results' }[engine];
  const heading = engine === 'bing' ? 'h2' : 'h3';
  const card = (id: string, label = '') =>
    '<li class="res-list b_algo"><' + heading + '><a href="https://example.org/' + id +
    '"><em>广告</em>法解读</a></' + heading + '>' + label + '</li>';
  const html = '<ul id="' + wrapper + '">' + card('paid', '<span>广告</span>') +
    card('promo', '<i class="ad-label"></i>') + card('article') + '</ul>';
  assert.deepEqual(parseSearchPage(engine, html).map(hit => hit.url), ['https://example.org/article'], engine);
}

function hit(title: string, url = 'https://example.org/') {
  return { title, url, engine: '360' };
}
const organic = hit('荣格《人类与象征》目录', 'https://book.douban.com/subject/36623119/');
const sales = hit('人类与象征 限时优惠');
const results = rankHits('荣格《人类与象征》第一章', [[
  sales, organic, hit('荣（汉语汉字）'), hit('人类进化史'), hit('【广告】人类与象征'),
  hit('人类与象征 原文', 'https://wenku.baidu.com/doc/1'),
  hit('人类与象征 书评', 'https://www.bing.com/aclick?x=1'),
  hit('人类与象征 下载', 'https://example.com/?utm_medium=cpc'),
]]);
assert.deepEqual(results.map(row => row.title), [organic.title, sales.title]);
assert.equal(rankHits('Man and His Symbols', [[hit('Man（英语单词）')]]).length, 0);
assert.equal(rankHits('Man and His Symbols', [[hit('Man and his dog')]]).length, 0);
assert.equal(rankHits('荣格 象征', [[hit('荣格个人生平')]]).length, 0);
assert.equal(rankHits('荣格', [[hit('企业网站建设')]]).length, 0);
assert.equal(rankHits('ESP32 墨水屏 局部刷新 残影', [[hit('ESP32电子墨水屏局部刷新残影解决方案')]]).length, 1);
console.log('Web search filters passed');
