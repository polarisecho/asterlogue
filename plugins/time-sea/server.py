"""Read-only local Time Sea adapter. No network listener, indexing jobs or database migrations."""
import hashlib
import io
import json
import re
import runpy
import sqlite3
import sys
import unicodedata
from collections import defaultdict
from contextlib import closing
from datetime import date
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve(strict=True)
DB = ROOT / '.local/time-sea-archive/archive.sqlite3'
SCANS = (ROOT / '文件库/原图').resolve(strict=True)
Timeline = runpy.run_path(str(ROOT / 'scripts/archive-timeline.py'))['TimelineLibrary']
SUMMARY_FILE = Path(__file__).resolve().parents[2] / 'host/data/time-sea/k20-summaries.json'
NOTE = '时间海以早期材料为主。人工标注可能仅为估计，自动日期是候选，K20创建时间不等于写作或事件时间。保留日期区间、原注和不确定性。OCR 未全面校对，可能漏字、错字、乱序。精确引用、数字、姓名、矛盾或难辨处请调用 sea_original 核对原图。不得用扫描时间推断创作日。'
def connect():
    d = sqlite3.connect(DB.as_uri()+'?mode=ro', uri=True, timeout=3)
    d.row_factory = sqlite3.Row
    d.execute('PRAGMA query_only=ON')
    d.execute('BEGIN')
    return d

def norm(text):
    return unicodedata.normalize('NFKC',str(text or '')).casefold().strip()

def catalog(d):
    tags = {}
    for prefix,table,parent in [('group','sea_tag_groups','sea:pages'),('tag','sea_tags','sea:pages'),('booktag','sea_book_tags','sea:books')]:
        for r in d.execute('SELECT id,name,description FROM '+table+' ORDER BY name'):
            key = prefix+':'+str(r['id'])
            tags[key] = dict(id=key,name=r['name'],usage=r['description'] or '',parentId=parent,useCount=0)
    for row in d.execute('SELECT tag_id,group_id FROM sea_tag_group_members ORDER BY group_id'):
        key,g='tag:'+str(row[0]),'group:'+str(row[1])
        if key in tags and g in tags:
            tags[key]['parentId']=g
    page,book=defaultdict(list),defaultdict(list)
    for pid,tid in d.execute('SELECT page_id,tag_id FROM sea_page_tag_members'):
        k='tag:'+str(tid)
        if k in tags: page[pid].append(k)
    for bid,tid in d.execute('SELECT book_id,tag_id FROM sea_book_tag_members'):
        k='booktag:'+str(tid)
        if k in tags: book[bid].append(k)
    keys={}
    for pid,bid in d.execute('SELECT id,book_id FROM sea_pages WHERE present=1'):
        direct=page[pid]+book[bid]
        ids=list(dict.fromkeys(direct+[tags[k]['parentId'] for k in direct]))
        for key in ids:
            if key in tags: tags[key]['useCount']+=1
        keys[pid]=ids
    return tags,keys

def sea_tags(query:str=''):
    """浏览时间海早期档案的人工标签及分组，返回标签 ID、上级和关联页数。可按词筛选。"""
    with closing(connect()) as d:
        tags,_=catalog(d)
        return dict(note=NOTE,tags=[t for t in tags.values() if norm(query) in norm(t['name']+' '+t['usage'])])

def span(start,end):
    return ' → '.join(dict.fromkeys(x for x in [start,end] if x)) or '时间未标注'

def k20_index():
    path=SUMMARY_FILE.parents[1]/'archive.db'
    if not path.is_file():return {}
    result={}
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=3)) as db:
        db.execute('PRAGMA query_only=ON')
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='k20_edges'").fetchone():return {}
        for key,meta,tid,name,ident,label,weight,aliases in db.execute("""
            SELECT l.target_id,l.label,t.id,t.name,a.label_id,coalesce(p.name,n.path),a.weight,p.aliases
            FROM topic_links l JOIN topics t ON t.id=l.topic_id
            JOIN topic_labels a ON a.topic_id=t.id AND a.src=l.target_id
            LEFT JOIN personal_terms p ON p.id=a.label_id LEFT JOIN classic_nodes n ON n.id=a.label_id
            WHERE l.kind='k20' ORDER BY a.weight DESC"""):
            if not label:continue
            item=result.setdefault(key,dict(hash=json.loads(meta)['sha256'],topic=name,topic_id=tid,tags=[],tag_ids=[],weights={},aliases=[]))
            item['tags'].append(label)
            item['tag_ids'].append(ident)
            item['weights'][label]=weight
            item['aliases'].extend(json.loads(aliases or '[]'))
        for left,right,anchor in db.execute("""
            SELECT x.target_id,y.target_id,e.anchor FROM k20_edges e
            JOIN topic_links x ON x.topic_id=e.a AND x.kind='k20'
            JOIN topic_links y ON y.topic_id=e.b AND y.kind='k20' WHERE e.mid=''"""):
            for source,target in [(left,right),(right,left)]:
                if source in result:
                    result[source].setdefault('shared_mentions',[]).append(dict(id=target,term=anchor))
    return result

def page_index():
    """星轨侧独立草稿和修订。只读仍可参与记忆的用户来源。"""
    path=SUMMARY_FILE.parents[1]/'archive.db'
    if not path.is_file():return {}
    result={}
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=3)) as db:
        db.execute('PRAGMA query_only=ON')
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='sea_page_drafts'").fetchone():return {}
        for page,model,draft in db.execute("SELECT page,model,draft FROM sea_page_drafts"):
            result[page]={'ai_draft':json.loads(draft),'summary_model':model}
        for page,kind,text,msg,quote,stamp,revision in db.execute("""
            SELECT e.page,e.kind,e.text,e.message,e.quote,e.created,e.id FROM sea_page_edits e
            JOIN messages m ON m.id=e.message JOIN sessions s ON s.id=m.session_id
            WHERE m.role='user' AND s.searchable=1 AND instr(m.content,e.quote)>0 ORDER BY e.id"""):
            entry=result.setdefault(page,{})
            edit=dict(id=revision,text=text,message=msg,quote=quote,created=stamp)
            if kind=='summary':
                entry.setdefault('summary_history',[]).append(edit)
                entry['summary']=text
            else:
                entry.setdefault('user_notes',[]).append(edit)
    for entry in result.values():
        draft=entry.get('ai_draft',{})
        entry.setdefault('summary',draft.get('摘要',''))
        entry['candidate_tags']=draft.get('候选标签','')
    return result

def records(d,scope):
    if scope in ('all','page'):
        tags,keys=catalog(d)
        pages=page_index()
        additions=defaultdict(list)
        for s,text in d.execute("SELECT scope,text FROM sea_canvas_annotations WHERE include_ocr=1 AND kind IN ('note','placeholder')"):
            additions[s].append(text or '')
        for r in d.execute("""SELECT p.*, b.name book, b.description book_info FROM sea_pages p JOIN sea_books b
          ON p.book_id=b.id WHERE p.present=1 ORDER BY b.name,p.section,p.page_no"""):
            pid=r['id']
            ids=keys[pid]
            title=' · '.join(str(v) for v in [r['book'],r['section'],'第%s页'%r['page_no']] if v)
            yield dict(**pages.get('page:'+pid,{}),id='page:'+pid,source='page',title=title,book=r['book'],start=r['date_start'] or '',end=r['date_end'] or '',
                time=' · '.join(filter(None,[('自动候选：' if r['date_source']=='auto' else '参考范围：')+span(r['date_start'],r['date_end']) if r['date_start'] else '时间未标注',r['date_label']])),date_source=r['date_source'] or '未标注',
                tag_ids=ids,tags=[tags[k]['name'] for k in ids if k in tags],text=r['ocr_text'] or '',
                descriptions=[('本子',r['book'],r['book_info'])]+[('标签组' if k.startswith('group:') else '标签',tags[k]['name'],tags[k]['usage']) for k in ids if k in tags and tags[k]['usage']],
                supplements=additions['page:'+pid],ocr='未全面校对' if r['ocr_text'] else '无识别文字，请申请原图')
    if scope in ('all','special'):
        for r in d.execute('SELECT * FROM sea_special_times'):
            yield dict(id='special:'+str(r['id']),source='special',title=r['title'],start=r['date_start'],end=r['date_end'],
                       time='参考时间：'+span(r['date_start'],r['date_end']),text=r['body'] or '')
    if scope in ('all','k20','reality'):
        index=k20_index() if scope!='reality' else {}
        summaries={}
        if scope!='reality' and SUMMARY_FILE.is_file():
            try: summaries=json.loads(SUMMARY_FILE.read_text('utf8'))
            except (OSError,ValueError): pass
        lib=Timeline(ROOT)
        lib.refresh()
        for doc in lib.documents.values():
            if scope not in ('all',doc['collection']): continue
            start,end=doc['date'],doc.get('date_end','')
            text='\n'.join(p['text'] if p['type']=='text' else '[图片附件]' for p in doc['content'])
            extra={}
            label=doc.get('date_label') or span(start,end)
            if doc['collection']=='k20':
                label='文档创建日期：'+start if start else '创建日期未标注'
                info=summaries.get(doc['id'])
                key=hashlib.sha256(json.dumps([doc['title'],doc.get('created_at') or '',text],ensure_ascii=False).encode()).hexdigest()
                if info and info.get('sha256')==key:
                    extra=dict(summary=info['summary'],keywords=info['keywords'],images=info['images'],summary_model=info['model'])
                    item=index.get(doc['id'])
                    if item and item['hash']==key:extra.update({k:v for k,v in item.items() if k!='hash'})
            yield dict(id=doc['id'],source=doc['collection'],title=doc['title'],folder=doc['folder'],
                       start=start,end=end,time=label,text=text,**extra)

def sea_search(query:str='',tag:str='',source:str='all',date_from:str='',date_to:str='',offset:int=0,limit:int=8,summaries_only:bool=False):
    """检索时间海早期材料及本子、标签、标签组描述。description_matches 仅为描述命中，不能当作页面原文。K20 可按星轨标签、分类或主题查。query 为关键词（空格分词），tag 填人工标签 ID 或原名。source 可选 all/page 扫描页/k20 文档/reality 事件/special 时间点。日期 YYYY-MM-DD，按区间交集，限日期会排除未标注页。可只指定来源浏览。部分扫描页含独立摘要、用户补充和AI候选标签。K20 含 Qwen 文字摘要及关键词，summaries_only=true 只看已有摘要。创建时间不代表写作日期。OCR 仅作线索。"""
    for value in (date_from,date_to):
        if value: date.fromisoformat(value)
    if date_from and date_to and date_from>date_to: raise ValueError('起止日期颠倒')
    if source not in ('all','page','k20','reality','special'): raise ValueError('未知来源')
    offset,limit=max(0,offset),min(30,max(1,limit))
    terms=norm(query).split()
    hits=[]
    with closing(connect()) as d:
        for rec in records(d,source):
            if summaries_only and not rec.get('summary'):continue
            rec.pop('shared_mentions',None)
            aliases=rec.pop('aliases',[])
            if tag and tag not in rec.get('tag_ids',[]) and norm(tag) not in [norm(v) for v in aliases+rec.get('tags',[])]:continue
            a,b=rec['start'],rec['end'] or rec['start']
            if (date_from or date_to) and (not a or (date_from and b<date_from) or (date_to and a>date_to)):continue
            draft=rec.pop('ai_draft',{})
            rec.pop('summary_history',None)
            notes=' '.join(v['text'] for v in rec.get('user_notes',[]))
            header=norm(' '.join([rec['title'],rec.get('topic',''),*aliases,rec.get('folder',''),*rec.get('tags',[]),*rec.get('keywords',[]),rec.get('summary',''),notes,rec.get('candidate_tags','')]))
            text=rec.pop('text')+'\n'+'\n'.join(rec.pop('supplements',[]))
            body=norm(text)
            score=sum(4*(t in header)+2*(t in body)+(t not in body and t in ''.join(body.split())) for t in terms)
            if draft and terms:
                detail=norm(' '.join(draft.get(k,'') for k in ['文字','图案','版面']))
                hits_detail=[t for t in terms if t in detail]
                if hits_detail:
                    score+=len(hits_detail)
                    rec['ai_matches']=hits_detail
            if notes and terms:score+=sum(6 for t in terms if t in norm(notes))
            matches=[]
            for kind,name,description in rec.pop('descriptions',[]):
                if not terms or not description:continue
                normalized=norm(description)
                pos=min((normalized.index(t) for t in terms if t in normalized),default=-1)
                if pos>=0:
                    matches.append(dict(kind=kind,name=name,excerpt=description[max(0,pos-45):pos+120]))
            if matches:
                rec['description_matches']=matches
                score+=1
            if terms and not score:continue
            start=max(0,min((body.index(t) for t in terms if t in body),default=0)-55)
            rec.pop('tag_ids',None)
            hits.append((score,dict(rec,excerpt=text[start:start+210].strip())))
    if source=='k20':hits.sort(key=lambda x:x[1]['start'],reverse=True)
    hits.sort(key=lambda x:-x[0])
    return dict(note=NOTE,total=len(hits),results=[r for _,r in hits[offset:offset+limit]],
                next_offset=offset+limit if offset+limit<len(hits) else None)

def sea_read(id:str,offset:int=0):
    """按 sea_search 返回的完整 id 读原文及时间来源。扫描页正文为可能有误的 OCR，必要时调用 sea_original。"""
    with closing(connect()) as d:
        for rec in records(d,id.partition(':')[0]):
            if rec['id']==id:
                offset=max(0,offset)
                text=rec['text']
                if 'descriptions' in rec:
                    rec['descriptions']=[dict(kind=k,name=n,text=v) for k,n,v in rec['descriptions'] if v]
                rec.update(text=text[offset:offset+8000],next_offset=offset+8000 if offset+8000<len(text) else None)
                if rec['source']=='page':rec['note']=NOTE
                return rec
    return dict(error='找不到该记录，请重新搜索')

def original_bytes(id,region):
    from PIL import Image
    if not id.startswith('page:'): raise ValueError('仅扫描页支持原图')
    with closing(connect()) as d:
        row=d.execute('SELECT path,reading_angle FROM sea_pages WHERE id=? AND present=1',(id[5:],)).fetchone()
    if not row: raise ValueError('未找到页面')
    path=Path(row['path']).resolve(strict=True)
    if not path.is_relative_to(SCANS) or path.suffix.lower() not in ('.jpg','.jpeg','.png','.webp'):raise ValueError('原图不可用')
    with Image.open(path) as src:
        im=src.rotate(int(row['reading_angle'] or 0)%360,expand=True) if row['reading_angle'] else src
        if region:
            if len(region)!=4 or not (0<=region[0]<region[2]<=100 and 0<=region[1]<region[3]<=100):
                raise ValueError('局部参数应为 0 到 100 的左、上、右、下百分比')
            im=im.crop(tuple(round(v*im.size[i%2]/100) for i,v in enumerate(region)))
        im.thumbnail((2048,2048),Image.Resampling.LANCZOS)
        out=io.BytesIO()
        im.convert('RGB').save(out,format='JPEG',quality=92)
        return out.getvalue()

def main():
    from mcp.server.fastmcp import FastMCP, Image
    from mcp.types import ToolAnnotations
    app=FastMCP('Time Sea',instructions=NOTE,log_level='WARNING')
    def sea_original(id:str,question:str,region:list[int]|None=None):
        """仅在 OCR 缺失、不可靠或需确认细节时向视觉模型申请扫描原图。id 必须是 page: 开头，question 说明核对内容。可用 region=[左,上,右,下] 百分比放大原图局部。"""
        if not question.strip(): raise ValueError('请说明核对内容')
        return Image(data=original_bytes(id,region),format='jpeg')
    for tool in (sea_tags,sea_search,sea_read,sea_original):
        app.tool(annotations=ToolAnnotations(readOnlyHint=True,destructiveHint=False,openWorldHint=False),structured_output=False)(tool)
    app.run(transport='stdio')

if __name__=='__main__':
    main()
