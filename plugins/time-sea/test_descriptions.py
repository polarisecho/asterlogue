"""Exercise live description changes in a temporary database, never in the archive."""
import runpy, sqlite3, sys, tempfile
from contextlib import closing
from pathlib import Path

api=runpy.run_path(str(Path(__file__).with_name('server.py')))
with tempfile.TemporaryDirectory() as tmp, closing(api['connect']()) as source:
    dest=Path(tmp)/'fixture.db'
    api['connect'].__globals__['DB']=dest
    with closing(sqlite3.connect(dest)) as db:
        for table in ('sea_pages','sea_books','sea_tag_groups','sea_tags','sea_book_tags',
                      'sea_tag_group_members','sea_page_tag_members','sea_book_tag_members','sea_canvas_annotations'):
            db.execute(source.execute('select sql from sqlite_master where name=?',(table,)).fetchone()[0])
            rows=source.execute('select * from '+table)
            db.executemany('insert into '+table+' values('+','.join('?' for _ in rows.description)+')',rows)
        db.commit()
        for table in ('sea_books','sea_tags','sea_tag_groups','sea_book_tags'):
            term='描述新增测试_'+table+'_k20'
            def find():
                return api['sea_search'](query=term,source='page')
            assert not find()['total']
            db.execute('update '+table+' set description=?',(term,))
            db.commit()
            result=find()
            if table!='sea_books':assert api['sea_tags'](query=term)['tags']
            if result['total']:
                hit=result['results'][0]
                assert hit['description_matches'] and term not in hit['excerpt']
                assert any(v['text']==term for v in api['sea_read'](hit['id'])['descriptions'])
            print(table,result['total'])
