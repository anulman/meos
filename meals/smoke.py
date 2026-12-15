# SPDX-License-Identifier: Apache-2.0
"""Run stdio → HTTP → SQLite acceptance on a throwaway copy of an import."""
import json, socket, sqlite3, subprocess, sys, tempfile, threading
from datetime import date,timedelta
from pathlib import Path
from meals import store
from meals.api.__main__ import Server

def check(client):
    def rpc(method, **params):
        client.stdin.write(json.dumps(dict(jsonrpc="2.0",id=1,method=method,params=params))+"\n")
        client.stdin.flush()
        return json.loads(client.stdout.readline())['result']
    rpc('initialize',protocolVersion='2025-06-18')
    def call(name, **args):
        response=rpc('tools/call',name='meals_'+name,arguments=args)
        if response.get("isError"):raise ValueError(response["content"])
        return response['structuredContent']
    tables={t['name']:t for t in call('catalog')['tables']}
    def view(t,v):
        table=tables[t]
        vid=next(i['id'] for i in table['views'] if i['name']==v)
        return call('rows',table=table['id'],view=vid)
    def counts():
        return {(t['name'],v['name']):view(t['name'],v['name'])['total'] for t in tables.values() for v in t['views']}
    before=counts()
    recipes=tables['Recipes']['id']
    for offset in range(0,10000,100):
        page=call('rows',table=recipes,offset=offset)
        recipe=next((r for r in page['rows'] if 'Mediterranean Fish Chowder' in r['fields'].get('Name','')),None)
        if recipe:break
        assert offset+100<page['total'],'Expected chowder in private fixture'
    menu=tables['Menu']['id']
    cmd=dict(op='create',table=menu,idempotencyKey='acceptance-create',fields={'Name':'Smoke meal','Date':str(date.today()+timedelta(days=2)),'Servings Required':5,'Component Recipes':[recipe['id']]})
    row=call('mutate',**cmd)
    assert call('mutate',**cmd)==row
    after=counts()
    print('view deltas',[(v,n-before[v]) for v,n in after.items() if n!=before[v]])
    assert after['Ingredient Uses','SHOPPING LIST']>before['Ingredient Uses','SHOPPING LIST']
    upd=dict(op='update',table=menu,id=row['id'],revision=row['revision'],fields={'Servings Required':3},idempotencyKey='acceptance-edit')
    changed=call('mutate',**upd)
    assert changed['fields']['Shop for yield']==3
    try:call('mutate',**dict(upd,idempotencyKey='acceptance-stale'))
    except ValueError:pass
    else:raise AssertionError('Stale write accepted')
    call('mutate',op='delete',table=menu,id=row['id'],revision=changed['revision'],idempotencyKey='acceptance-remove')
    end=counts()
    assert before==end,[(v,before[v],end[v]) for v in before if end[v]!=before[v]]
    print('PASS',len(before),'views restored')

if __name__=='__main__':
    with tempfile.TemporaryDirectory() as tmp:
        db=tmp+'/copy.db'
        with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=ro',uri=True) as src,sqlite3.connect(db) as dest:
            src.backup(dest)
        path=tmp+'/api.sock'
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(path)
            listener.listen()
            with Server(listener,db,store) as server:
                threading.Thread(target=server.serve_forever,daemon=True).start()
                with subprocess.Popen([sys.executable,'-B','-m','meals.mcp',path],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as client:
                    try:check(client)
                    finally:client.stdin.close();server.shutdown()
