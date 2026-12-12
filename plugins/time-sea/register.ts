// Explicit, additive copy into the AsterLogue database. Run with the host stopped.
import { DatabaseSync, backup } from 'node:sqlite';
import { mcpStore } from '../../host/src/mcp.ts';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const [dbPath,python,script,root]=process.argv.slice(2);
assert.ok(dbPath && existsSync(dbPath) && existsSync(python) && existsSync(script) && existsSync(root));
const file=dbPath+'.mcp.json';
const before=existsSync(file)?readFileSync(file,'utf8'):'[]';
const existing=JSON.parse(before);
const prior=existing.find((s:any)=>s.name==='时间海');
assert.ok(!prior || prior.seaTags,'Name already used by another service');
const stage=file+'.'+randomUUID()+'.tmp';
writeFileSync(stage,before,{flag:'wx',mode:0o600});
const store=mcpStore(stage);
const test:any=await store.manage({action:'test',id:prior?.id,name:'时间海',integration:'time-sea',
  config:{command:python,args:['-B','-X','utf8',script,root]}});
assert.ok(test.preview,test.error);
const names=test.preview.tools.map((t:any)=>t.name);
assert.deepEqual(names.sort(),['sea_original','sea_read','sea_search','sea_tags']);
assert.ok((await store.manage({action:'save',token:test.preview.id,tools:prior?.tools.map((t:any)=>t.name)??names}) as any).saved);
const entries=JSON.parse(readFileSync(stage,'utf8'));
const entry=entries.find((e:any)=>e.id===test.preview.id);
if (prior) entry.id=prior.id;
assert.ok(entry.seaTags?.length>0);
entry.mappings ??= {};
const db=new DatabaseSync(dbPath,{timeout:3000});
const folder=join(dirname(dbPath),'backups','time-sea-'+Date.now());
mkdirSync(folder,{recursive:true});
await backup(db,join(folder,'archive.db'));
writeFileSync(join(folder,'mcp.json'),before,{mode:0o600});
const b=new DatabaseSync(join(folder,'archive.db'),{readOnly:true});
assert.equal(b.prepare('pragma quick_check').get()?.quick_check,'ok');
b.close();
console.log('Backup',folder);
const count=(table:string)=>db.prepare('select count(*) n from '+table).get()?.n;
const check=['messages','round_summaries','topics','topic_labels','personal_term_pending','personal_term_links','node_bindings'];
const counts=check.map(count);
let added=0,matched=0;
db.exec('BEGIN IMMEDIATE');
try {
  db.exec('CREATE TABLE IF NOT EXISTS personal_term_names(term_id TEXT PRIMARY KEY,origin TEXT NOT NULL)');
  const rows=[{id:'sea:root',name:'时间海'},{id:'sea:pages',name:'时间海 · 页面标签',parentId:'sea:root'},
    {id:'sea:books',name:'时间海 · 书本标签',parentId:'sea:root'},...entry.seaTags];
  const local=db.prepare('select id,name,aliases from personal_terms').all() as {id:string;name:string;aliases:string}[];
  const norm=(s:string)=>s.normalize('NFKC').trim().toLowerCase();
  for(const row of rows){
    const old=entry.mappings[row.id];
    if(old) continue;
    const exact=local.find(t=>norm(t.name)===norm(row.name));
    const aliases=local.filter(t=>JSON.parse(t.aliases).some((a:string)=>norm(a)===norm(row.name)));
    const found=exact ?? (aliases.length===1?aliases[0]:null);
    if(found){entry.mappings[row.id]=found.id;matched++;continue;}
    const id=randomUUID();
    const parent=entry.mappings[row.parentId];
    if(row.parentId)assert.ok(parent && db.prepare('select id from personal_terms where id=?').get(parent),'Missing local parent, stop without changing tags');
    db.prepare("insert into personal_terms(id,name,aliases,usage,created_at) values(?,?,'[]',?,?)")
      .run(id,row.name,row.usage || '',Date.now());
    db.prepare("INSERT INTO personal_term_names VALUES(?,'sea')").run(id);
    if(parent)db.prepare('insert into personal_term_parents(child_id,parent_id) values(?,?)').run(id,parent);
    // Curated source tags must not enqueue an automatic merge/reparent batch.
    db.prepare('delete from personal_term_pending where term_id=?').run(id);
    entry.mappings[row.id]=id;
    added++;
  }
  assert.deepEqual(check.map(count),counts);
  assert.equal(db.prepare('pragma quick_check').get()?.quick_check,'ok');
  assert.equal(existsSync(file)?readFileSync(file,'utf8'):'[]',before);
  writeFileSync(stage,JSON.stringify(entries));
  renameSync(stage,file);
  try { db.exec('COMMIT'); } catch(error) {writeFileSync(file,before);throw error;}
  console.log({source:entry.seaTags.length,added,matched,checked:check.length});
} catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}finally{db.close();}
