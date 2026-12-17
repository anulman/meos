# SPDX-License-Identifier: Apache-2.0
"""Run the actual controller against local synthetic files, with host boundaries mocked."""
import argparse
import contextlib
import hashlib
import http.client
import importlib.machinery
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

MIB=1024**2
HERE=Path(__file__).resolve().parent
CONTROLLER=HERE/'calendar-upgrade.py'
exec_module=importlib.machinery.SourceFileLoader.exec_module
lstat=Path.lstat
absolute=Path.absolute
join=Path.__truediv__
replace=os.replace
disk_usage=shutil.disk_usage
run='f'*32
name='meos-acceptance-'+run
volume=name+'-data'
image='sha256:'+'1'*64
candidate='sha256:'+'2'*64
origin='https://synthetic.invalid'

def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def put(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(obj))
    path.chmod(0o600)

def files(root,contents):
    for n,value in contents.items():
        target=root/n
        target.parent.mkdir(parents=True,exist_ok=True)
        target.write_text(value)
    return {n:digest(root/n) for n in contents}

def fixture(base):
    root=base/'proc/42/root/data'
    (root/'data').mkdir(parents=True)
    with sqlite3.connect(root/'data/main.db') as db:
        db.execute('CREATE TABLE _meos_instance (instance_id,environment)')
        db.execute('INSERT INTO _meos_instance VALUES (?,?)',(run,'production'))
        db.execute('CREATE TABLE _meos_deployment (id,origin)')
        db.execute('INSERT INTO _meos_deployment VALUES (?,?)',(1,origin))
        tables=runpy.run_path(str(HERE/'calendar-preservation.py'))['REQUIRED_TABLES']
        for table in tables:
            db.execute(f'CREATE TABLE "{table}" (id)')
            db.execute(f'INSERT INTO "{table}" VALUES (1)')
    # Allocated, not a sparse file. No production data.
    with (root/'data/synthetic.bin').open('wb') as f:
        chunk=b'd' * MIB
        for _ in range(329):
            f.write(chunk)
    assert (root/'data/synthetic.bin').stat().st_blocks*512>=329*MIB
    old={'config.textproto':'old','wasm/meos.wasm':'old-wasm','migrations/main/U1__fixture.sql':'same'}
    files(root,old)
    new={**old,'config.textproto':'new','wasm/meos.wasm':'new-wasm'}
    expected=files(base/'bundle',new)
    put(base/'bundle/runtime-manifest.json',{'image':candidate,'files':expected})
    put(base/'release/manifest.json',{'image':candidate,'status':'qualification-only'})
    put(base/'state.json',{'instanceId':run,'image':image,'containerId':'old','volume':volume,
                           'environment':'acceptance','origin':origin})
    put(base/'backup.json',{'synthetic':True})
    return root,old,new

def invoke(base,root,case,out):
    config={'instanceId':run,'sources':{'native':str(root)},'runtimeStateFile':str(base/'state.json'),
            'requiredPreupgrade':case!='disabled-backup'}
    admission={'status':'approved-calendar-preserved-upgrade','reviewer':'synthetic','evidence':'fixture',
               'newImage':candidate,'environment':'acceptance','output':str(out)}
    for key,path in {
        'script':CONTROLLER,'preservation':HERE/'calendar-preservation.py',
        'depotRuntime':HERE/'calendar-depot-runtime.py','backupTool':HERE.parent/'tools/backup/meos-backup.py',
        'runtimeManifest':base/'bundle/runtime-manifest.json','state':base/'state.json',
        'manifest':base/'release/manifest.json',
    }.items():
        admission[key+'SHA256']=digest(path)
    if case!='default':
        admission['largeVolume']={'schema':1,'ceilings':{'dataBytes':(329 if case=='undersized' else 340)*MIB,
             'oldRuntimeBytes':MIB,'newRuntimeBytes':MIB},'maxDataEntries':4,
             'recoveryEvidence':'synthetic fixture only','backupConfigSHA256':digest(base/'backup.json')}
    if case in ('local-conflict','interrupt','local-success'):
        del admission['largeVolume']['backupConfigSHA256']
        admission['largeVolume']['backupMode']='local-cold-copy'
        if case!='local-conflict':
            config=None
    if case=='backup-policy-drift':
        admission['largeVolume']['backupConfigSHA256']='0'*64
    if case=='wrong-backup-depot':
        config['sources']['native']=str(base/'different-synthetic-depot')
    put(base/'admission.json',admission)
    event_log=base/(case+'.log')
    def log(s):
        with event_log.open('a') as f:
            f.write(s+'\n')
            f.flush()
            os.fsync(f.fileno())
    def load(self,mod):
        exec_module(self,mod)
        if mod.__name__=='meos_backup':
            mod.config=lambda path:(config,None)
            mod.locked=lambda c:contextlib.nullcontext(base)
            def backup(*args):
                log('backup: verified boundary stub')
                return {'instanceId':run,'dataRestoreSucceededAt':None if case=='unverified-backup' else 'synthetic'}
            mod.backup=backup
    def info(self):
        s=lstat(self)
        # Stub only fixture identity metadata required by root-owned admission.
        if self==base or self in base.parents or self.is_relative_to(base):
            fields=list(s)
            fields[4]=0
            fields[0]&=~0o022
            return os.stat_result(fields)
        return s
    running={'old':True,'new':False}
    labels={'meos.environment':'acceptance','meos.acceptance.run':run}
    cmd=['/bin/trail','--depot','/data','--public-url',origin,'run','--address','unix:/data/server.sock',
         '--admin-address','unix:/data/admin.sock']
    def inspect(cid):
        return {'Id':cid,'Image':image if cid=='old' else candidate,'Name':'/'+name,
                'State':{'Running':running[cid],'Pid':42},
                'Config':{'User':'10001:10001','Env':['RUST_LOG=warn','XDG_CACHE_HOME=/data/.cache'],
                          'Labels':labels,'Cmd':cmd},
                'HostConfig':dict(NetworkMode='none',ReadonlyRootfs=True,Privileged=False,Binds=[],PortBindings={},
                                  CapDrop=['ALL'],CapAdd=[],SecurityOpt=['no-new-privileges'],PidMode='',IpcMode='private',Devices=[]),
                'Mounts':[dict(Type='volume',Name=volume,Destination='/data',Source=str(root))]}
    def run_command(args,**kwargs):
        head,*rest=args
        assert (head,rest[:2])==('/usr/bin/docker',['--host','unix:///var/run/docker.sock']),args
        verb,*arg=rest[2:]
        def result(value):
            return SimpleNamespace(returncode=0,stdout=json.dumps([value]).encode())
        if verb=='inspect':
            if arg[0]==candidate:
                return result({'Id':candidate,'Config':{'User':'10001:10001'}})
            if arg[0] not in [name,'old','new']:
                assert arg[0].startswith(name+'-rollback-')
                return SimpleNamespace(returncode=1)
            return result(inspect('old' if arg[0]==name else arg[0]))
        if verb=='volume':
            assert arg==['inspect',volume]
            return result(dict(Mountpoint=str(root),Name=volume,Labels=labels,Driver='local',Options=None))
        log(verb)
        if verb=='stop':
            running['old']=False
            if case=='success':
                for entry in ('server.sock','admin.sock'):
                    (root/entry).unlink()
        elif verb=='start':
            running['new']=True
        elif verb=='rename':
            assert not running['old']
        elif verb=='create':
            return SimpleNamespace(returncode=0,stdout=b'new')
        elif verb=='ps':
            return SimpleNamespace(returncode=0,stdout=b'other' if case=='writer' else b'')
        else:
            raise AssertionError(args)
        return SimpleNamespace(returncode=0,stdout=b'')
    def hard_stop(src,dst):
        replace(src,dst)
        if case=='interrupt' and dst==root/'config.textproto':
            os.kill(os.getpid(),signal.SIGKILL)
    argv=[str(CONTROLLER),'--state',str(base/'state.json'),'--release',str(base/'release'),
          '--admission',str(base/'admission.json'),'--output',str(out),'--runtime',str(base/'bundle')]
    def usage(path):
        if case=='no-space':
            return SimpleNamespace(free=5*1024*MIB+300*MIB)
        return disk_usage(path)
    with patch.object(sys,'argv',argv),patch.object(os,'geteuid',return_value=0),patch.object(Path,'lstat',info), \
         patch.object(Path,'absolute',lambda p:base/('missing.json' if config is None else 'backup.json') if str(p)=='/etc/meos/backup.json' else absolute(p)), \
         patch.object(Path,'__truediv__',lambda p,n:join(base/'proc' if str(p)=='/proc' else p,n)), \
         patch.object(importlib.machinery.SourceFileLoader,'exec_module',load),patch.object(os,'chown'), \
         patch.object(subprocess,'run',run_command),patch.object(os,'replace',hard_stop),patch.object(shutil,'disk_usage',usage), \
         patch.object(http.client.HTTPConnection,'request'), \
         patch.object(http.client.HTTPConnection,'getresponse',return_value=SimpleNamespace(
             status=200,read=lambda n:json.dumps({'instanceId':run,'environment':'production'}).encode())):
        # The real subprocess runner is never reached; no host socket or external I/O.
        runpy.run_path(str(CONTROLLER),run_name='__main__')

def rollback_files(root,out,old,new):
    # Fixture-only reconciliation. Native operator recovery remains separately admitted.
    plan=json.loads((out/'runtime-plan.json').read_text())
    verified=json.loads((out/'cold-copy.json').read_text())['sha256']
    for name,sha in verified.items():
        assert digest(out/'cold-data-copy'/name)==digest(root/'data'/name)==sha
    for name in old:
        active=root/name
        assert digest(active) in {plan['before'][name],plan['after'][name]}
        retained=out/'old-runtime'/name
        assert digest(retained)==plan['before'][name]
        pending=active.with_name(active.name+'.calendar-pending')
        if pending.exists():
            assert digest(pending)==plan['after'][name]
            pending.unlink()
        temp=active.with_name(active.name+'.fixture-recovery')
        shutil.copyfile(retained,temp)
        replace(temp,active)
    assert all((root/n).read_text()==v for n,v in old.items())

def socket_entry(path):
    fd=os.open(path.parent,os.O_RDONLY|os.O_DIRECTORY)
    try:
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(f'/proc/self/fd/{fd}/{path.name}')
    finally:
        os.close(fd)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--scratch',type=Path,required=True)
    a=parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='synthetic-calendar-',dir=a.scratch.resolve()) as t:
        base=Path(t)
        root,old,new=fixture(base)
        print('synthetic data bytes:',sum(p.stat().st_size for p in (root/'data').iterdir()),flush=True)
        for case,message in [
            ('default','default 100 MiB'),('undersized','component ceiling'),('no-space','filesystem reserve'),
            ('backup-policy-drift','Backup policy differs'),('wrong-backup-depot','backup policy does not cover'),
            ('disabled-backup','requires active preupgrade backup'),('unverified-backup','restore receipt required'),
            ('local-conflict','conflicts with existing backup policy'),('writer','Another writer')]:
            out=base/case
            try:
                invoke(base,root,case,out)
            except (AssertionError,RuntimeError) as e:
                assert message in str(e),(case,str(e))
            else:
                raise AssertionError(case+' incorrectly admitted')
            assert out.exists()==(case=='writer')
            log=base/(case+'.log')
            assert not log.exists() or 'rename' not in log.read_text()
            print(case+': rejected — '+message,flush=True)
        forbidden=root/'data/alias'
        os.link(root/'data/synthetic.bin',forbidden)
        try:
            invoke(base,root,'hardlink',base/'hardlink')
        except AssertionError as e:
            assert 'Unsafe data entry' in str(e),str(e)
        else:
            raise AssertionError('hardlinked data admitted')
        finally:
            forbidden.unlink()
        assert not (base/'hardlink').exists()
        print('hardlink: rejected before backup',flush=True)
        bundle=base/'bundle'
        original_manifest=json.loads((bundle/'runtime-manifest.json').read_text())
        added='migrations/main/U2__additive.sql'
        put(bundle/'runtime-manifest.json',{**original_manifest,'files':{
            **original_manifest['files'],**files(bundle,{added:'new migration'})}})
        try:
            invoke(base,root,'migration',base/'migration')
        except AssertionError as e:
            assert 'identical migrations' in str(e),str(e)
        else:
            raise AssertionError('expanded admission allowed migration')
        finally:
            (bundle/added).unlink()
            put(bundle/'runtime-manifest.json',original_manifest)
        assert not (base/'migration').exists()
        print('additional migration: rejected before backup',flush=True)
        for case,entry,create in [
            ('orphan-socket','server.sock',socket_entry),
            ('dangling-symlink','admin.sock',lambda p:p.symlink_to('missing')),
            ('regular-file','admin.sock',lambda p:p.write_text('keep'))]:
            path=root/entry
            create(path)
            entry_before=path.lstat()
            out=base/case
            state_before=(base/'state.json').read_bytes()
            try:
                invoke(base,root,case,out)
            except RuntimeError as e:
                assert f'Leftover {entry}' in str(e),str(e)
                assert 'prior pinned systemd' in str(e) and 'fresh reviewed attempt' in str(e)
            else:
                raise AssertionError(case+' incorrectly admitted')
            assert path.lstat()==entry_before
            assert (base/'state.json').read_bytes()==state_before
            assert all((root/n).read_text()==v for n,v in old.items())
            assert (out/'stopped.json').exists() and not (out/'old-runtime').exists()
            assert (base/(case+'.log')).read_text().splitlines()==['backup: verified boundary stub','stop','ps']
            path.unlink()
            print(case+': refused after stop without changing entry or runtime',flush=True)
        out=base/'interrupted'
        pid=os.fork()
        if pid==0:
            try:
                invoke(base,root,'interrupt',out)
            except BaseException:
                import traceback
                traceback.print_exc()
            os._exit(1)
        assert os.waitstatus_to_exitcode(os.waitpid(pid,0)[1])==-signal.SIGKILL
        assert (root/'config.textproto').read_text()==new['config.textproto']
        assert (root/'wasm/meos.wasm').read_text()==old['wasm/meos.wasm']
        assert not (out/'receipt.json').exists()
        try:
            invoke(base,root,'interrupt',out)
        except AssertionError as e:
            assert 'Existing transition' in str(e),str(e)
        else:
            raise AssertionError('interruption allowed automatic retry')
        rollback_files(root,out,old,new)
        print('SIGKILL after first rename: mixed runtime recovered; retained cold bytes unchanged',flush=True)
        out=base/'local-success'
        invoke(base,root,'local-success',out)
        assert not (out/'verified-preupgrade-backup.json').exists()
        assert 'backup:' not in (base/'local-success.log').read_text()
        assert (out/'receipt.json').exists()
        rollback_files(root,out,old,new)
        print('local-only: verified cold copy and rollback without remote backup',flush=True)
        out=base/'success'
        for entry in ('server.sock','admin.sock'):
            socket_entry(root/entry)
        invoke(base,root,'success',out)
        assert json.loads((out/'receipt.json').read_text())['status']=='backend-upgraded-web-held'
        assert all((root/n).read_text()==v for n,v in new.items())
        rollback_files(root,out,old,new)
        print('successful controller transition and file rollback verified on allocated data',flush=True)

if __name__=='__main__':
    main()
