import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {addMiscFile,importTextFolder,readTextFile,searchTextFiles} from '../src/archive-files.ts';
mkdirSync('data',{recursive:true});
const root=mkdtempSync('data/brief-');
try {
  const docs = [
    ['1.json', '{"created_at":"2025-12-31T17:02:03Z","summary":"星轨计划"}','原文时间 2026-01-01 01:02:03 北京时间 · 星轨计划'],
    ['2.md', '---\ndate: "2024-02-29"\n---\n# 星轨日志\n正文', '原文日期 2024-02-29 · 星轨日志'],
    ['3.json','[{"date":"2001-01-01","title":"星轨"}]','文件修改时间 2026-03-01 08:00:00 北京时间'],
    ['4.md','# 星轨\n日期：2025年2月29日','文件修改时间 2026-03-01 08:00:00 北京时间'],
    ['5.jsonl','{"date":"2020-01-01","title":"星轨"}','文件修改时间 2026-03-01 08:00:00 北京时间'],
  ];
  const form=new FormData();
  form.append('name','笔记');
  for(const [name,text] of docs) {
    form.append('path','笔记/子目录/'+name);
    form.append('file',new File([text],name));
    form.append('modified',String(Date.parse('2026-03-01T00:00:00Z')));
  }
  assert.equal((await importTextFolder(root,form)).copied,docs.length);
  const hits=searchTextFiles(root,'星轨',10);
  for(const [name,text,expected] of docs) {
    const doc=readTextFile(root,'笔记/子目录/'+name);
    assert.equal(doc.content,text);
    assert.ok(doc.brief.startsWith(expected),doc.brief);
    assert.equal(hits.find(x=>x.path===doc.path)?.brief,doc.brief);
  }
  const misc=new FormData();
  misc.append('file',new File(['# 示例笔记正文'],'test.md.txt'));
  misc.append('name','示例笔记.md');
  misc.append('time','约 3 月中旬，另有部分在 5 月');
  const {path}=await addMiscFile(root,misc);
  const saved=readTextFile(root,path);
  assert.equal(saved.content,'# 示例笔记正文');
  assert.equal(saved.at,null);
  assert.match(saved.brief,/约 3 月中旬.*5 月/);
  assert.equal(searchTextFiles(root,'示例笔记',5).length,1);
  await assert.rejects(addMiscFile(root,misc),/同名/);
  misc.set('name','../test.md');
  await assert.rejects(addMiscFile(root,misc));
  console.log('PASS imported dates, search, previews and originals');
} finally { rmSync(root,{recursive:true}); }
