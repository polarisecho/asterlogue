"""Import a reviewed K20 plan into an existing AsterLogue database once, atomically."""
import json, sqlite3, sys, time, uuid
from datetime import datetime
from pathlib import Path

def uid(key):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'asterlogue/time-sea/'+key))

def apply(db, plan, summaries):
    db.execute('BEGIN IMMEDIATE')
    if not plan or set(plan)!=set(summaries) or db.execute("SELECT 1 FROM topic_links WHERE kind='k20'").fetchone():
        raise ValueError('Incomplete plan or already indexed')
    def term(name,parent):
        row=db.execute('SELECT id FROM personal_terms WHERE name=?',(name,)).fetchone()
        if row:return row[0]
        tid=uid('tag/'+name)
        db.execute('INSERT INTO personal_terms(id,name,created_at) VALUES(?,?,?)',(tid,name,int(time.time()*1000)))
        db.execute("INSERT INTO personal_term_names VALUES(?,'sea')",(tid,))
        db.execute('DELETE FROM personal_term_pending WHERE term_id=?',(tid,))
        db.execute('INSERT INTO personal_term_parents VALUES(?,?)',(tid,parent))
        return tid
    root=db.execute("SELECT id FROM personal_terms WHERE name='时间海'").fetchone()[0]
    group=term('K20 文档',root)
    db.execute('CREATE TABLE k20_edges(a TEXT,b TEXT,anchor TEXT,mid TEXT,PRIMARY KEY(a,b))')
    db.execute("CREATE TRIGGER k20_cleanup AFTER DELETE ON topics BEGIN DELETE FROM k20_edges WHERE a=old.id OR b=old.id; END")
    for key,r in plan.items():
        if not key.startswith('k20:') or any(r[f]!=summaries[key][f] for f in ('sha256','title','summary','created_at')):
            raise ValueError('Stale plan')
        tid=uid(key)
        at=int(datetime.fromisoformat(r['created_at']).timestamp()*1000) if r['created_at'] else 0
        meta=json.dumps({f:r[f] for f in ('title','folder','sha256','quote','created_at')},ensure_ascii=False)
        db.execute('INSERT INTO topics(id,name,at,gist) VALUES(?,?,?,?)',(tid,r['topic'],at,r['title']+' · '+r['summary']))
        db.execute("INSERT INTO topic_links VALUES(?,'k20',?,?,?,?)",(tid,key,key,meta,at))
        for kind in ('classic','personal'):
            items=r[kind]+([dict(id=group,weight=1,name='K20 文档')] if kind=='personal' else [])
            for p in items:
                ident=p['id'] or term(p['name'],group)
                sql='SELECT name FROM personal_terms WHERE id=?' if kind=='personal' else 'SELECT path FROM classic_nodes WHERE id=?'
                if db.execute(sql,(ident,)).fetchone()[0].split(' → ')[-1]!=p['name'] or p['weight'] not in (1,2,3):
                    raise ValueError('Label changed')
                db.execute('INSERT INTO topic_labels VALUES(?,?,?,?,?,?)',(tid,kind,ident,p['weight'],key,at))
        for edge in r['links']:
            other=edge['id']
            if other in plan:
                left,right=sorted([tid,uid(other)])
            else:
                left,right=tid,other
                row=db.execute("SELECT m.content FROM topic_links l JOIN messages m ON m.id=l.target_id WHERE l.kind='l0' AND l.topic_id=? AND m.id=? AND m.role='user'",(other,edge['mid'])).fetchone()
                if not row or edge['anchor'].casefold() not in row[0].casefold():continue
            db.execute('INSERT OR IGNORE INTO k20_edges VALUES(?,?,?,?)',(left,right,edge['anchor'],edge['mid']))
    if db.execute('PRAGMA quick_check').fetchone()[0]!='ok':raise ValueError('Database check failed')
    print(db.execute("SELECT count(*),sum(mid<>'' ) FROM k20_edges").fetchone())
    print(db.execute("SELECT label_kind,count(*),count(distinct label_id) FROM topic_labels WHERE src LIKE 'k20:%' GROUP BY label_kind").fetchall())

if __name__=='__main__':
    path,review,summary=map(Path,sys.argv[1:])
    with sqlite3.connect(path.resolve(strict=True).as_uri()+'?mode=rw',uri=True) as db:
        apply(db,json.loads(review.read_text('utf8')),json.loads(summary.read_text('utf8')))
