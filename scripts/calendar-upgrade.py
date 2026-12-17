# SPDX-License-Identifier: Apache-2.0
"""Exact-admission, preserved-volume backend transition. Never creates/reseeds data.
Retains old container, cold data copy, state and units for rollback. Leaves web
stopped until independently reviewed web/Calendar activation completes. All
arguments are non-secret paths. Interrupted transitions require reconciliation.
"""
import atexit,argparse,hashlib,importlib.util,http.client,json,os,pathlib,re,shutil,socket,sqlite3,stat,subprocess,sys,time
if not __debug__ or os.geteuid()!=0:
 raise SystemExit("Controller requires root and Python assertions enabled")
p=argparse.ArgumentParser();p.add_argument('--state',required=True);p.add_argument('--release',required=True);p.add_argument('--admission',required=True);p.add_argument('--output',required=True);p.add_argument('--runtime',required=True);a=p.parse_args()
clean={'PATH':'/usr/bin:/bin'}
def secure(path,private=False):
 path=pathlib.Path(path).absolute();i=path.lstat();assert stat.S_ISREG(i.st_mode) and i.st_uid==0 and not i.st_mode&0o022 and i.st_nlink==1
 if private:assert stat.S_IMODE(i.st_mode)==0o600
 for parent in path.parents:
  i=parent.lstat();assert stat.S_ISDIR(i.st_mode) and i.st_uid==0 and not i.st_mode&0o022
 return path
state_path=secure(a.state,True);release=pathlib.Path(a.release).absolute();manifest_path=secure(release/'manifest.json');admission_path=secure(a.admission,True)
state=json.loads(state_path.read_text());manifest=json.loads(manifest_path.read_text());admission=json.loads(admission_path.read_text())
runtime=pathlib.Path(a.runtime).absolute();runtime_manifest_path=secure(runtime/'runtime-manifest.json');runtime_manifest=json.loads(runtime_manifest_path.read_text())
assert admission['status']=='approved-calendar-preserved-upgrade' and admission['reviewer'] and admission['evidence']
assert admission['scriptSHA256']==hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest()
preservation_path=pathlib.Path(__file__).with_name('calendar-preservation.py');assert admission['preservationSHA256']==hashlib.sha256(preservation_path.read_bytes()).hexdigest()
sys.dont_write_bytecode=True
spec=importlib.util.spec_from_file_location('calendar_preservation',preservation_path);preservation=importlib.util.module_from_spec(spec);spec.loader.exec_module(preservation)
depot_path=pathlib.Path(__file__).with_name('calendar-depot-runtime.py');assert admission['depotRuntimeSHA256']==hashlib.sha256(depot_path.read_bytes()).hexdigest()
spec=importlib.util.spec_from_file_location('calendar_depot',depot_path);depot=importlib.util.module_from_spec(spec);spec.loader.exec_module(depot)
assert admission['runtimeManifestSHA256']==hashlib.sha256(runtime_manifest_path.read_bytes()).hexdigest()
assert runtime_manifest['image']==manifest['image'];expected_runtime=runtime_manifest['files']
for relative in expected_runtime:secure(runtime/relative)
depot.verify_bundle(runtime,expected_runtime)
assert admission['stateSHA256']==hashlib.sha256(state_path.read_bytes()).hexdigest() and admission['manifestSHA256']==hashlib.sha256(manifest_path.read_bytes()).hexdigest()
assert state['environment'] in ['production','acceptance'] and admission['environment']==state['environment']
if state['environment']=='production':assert manifest['status']=='independently-reviewed' and manifest['runtimeUse']=='production-reviewed'
else:assert manifest['status'] in ['qualification-only','independently-reviewed']
assert re.fullmatch('sha256:[a-f0-9]{64}',manifest['image']) and manifest['image']==admission['newImage']
run=state['instanceId'];assert re.fullmatch('[a-f0-9]{32}',run)
assert re.fullmatch(r'https://[a-z0-9.-]+',state['origin']) and len(state['origin'])<=300
name='meos-'+state['environment']+'-'+run;assert state['volume']==name+'-data';rollback=name+'-rollback-'+state['image'][7:19]+'-'+hashlib.sha256(str(a.output).encode()).hexdigest()[:8]
out=pathlib.Path(a.output).absolute();assert str(out)==admission['output'] and not out.exists(),'Existing transition: reconcile, never retry automatically'
for parent in out.parents:
 i=parent.lstat();assert stat.S_ISDIR(i.st_mode) and i.st_uid==0 and not i.st_mode&0o022
# No transition directory or runtime mutation before the optional backup gate.
backup_path=pathlib.Path(__file__).resolve().parents[1]/'tools/backup/meos-backup.py'
assert admission['backupToolSHA256']==hashlib.sha256(backup_path.read_bytes()).hexdigest()
backup_spec=importlib.util.spec_from_file_location('meos_backup',backup_path);backup_tool=importlib.util.module_from_spec(backup_spec);backup_spec.loader.exec_module(backup_tool)
def command(*args):
 r=subprocess.run(args,env=clean,capture_output=True,timeout=90);assert r.returncode==0,'Operation failed; reconcile retained transition state';return r.stdout
def docker(*args):return command('/usr/bin/docker','--host','unix:///var/run/docker.sock',*args)
def save(name,value):
 p=out/(name+'.pending');fd=os.open(p,os.O_CREAT|os.O_WRONLY|os.O_EXCL|os.O_NOFOLLOW,0o600)
 with os.fdopen(fd,'w') as f:json.dump(value,f,indent=2);f.write('\n');f.flush();os.fsync(f.fileno())
 os.replace(p,out/name);sync_directory(out)
def inspect(target):return json.loads(docker('inspect',target))[0]
old=inspect(name);v=json.loads(docker('volume','inspect',state['volume']))[0]
def verify(c,image,cid,running=None):
 h=c['HostConfig'];assert c['Id']==cid and c['Image']==image
 if running is not None:assert c['State']['Running']==running
 assert c['Config']['User']=='10001:10001' and set(c['Config']['Env'])=={'RUST_LOG=warn','XDG_CACHE_HOME=/data/.cache'}
 assert h['NetworkMode']=='none' and h['ReadonlyRootfs'] and not h['Privileged'] and not h['Binds'] and not h['PortBindings'] and not h.get('VolumesFrom') and h['CapDrop']==['ALL'] and not h['CapAdd'] and h['SecurityOpt']==['no-new-privileges'] and not h['PidMode'] and h['IpcMode']=='private' and not h['Devices']
 label='meos.'+('production.instance' if state['environment']=='production' else 'acceptance.run')
 for labels in [c['Config']['Labels'],v['Labels']]:assert labels[label]==run and labels['meos.environment']==state['environment']
 mounts=[m for m in c['Mounts'] if m['Type']!='tmpfs'];assert len(mounts)==1 and mounts[0]['Name']==v['Name']==state['volume'] and mounts[0]['Destination']=='/data' and mounts[0]['Source']==v['Mountpoint'] and v['Driver']=='local' and not v['Options']
 assert c['Config']['Cmd']==['/bin/trail','--depot','/data','--public-url',state['origin'],'run','--address','unix:/data/server.sock','--admin-address','unix:/data/admin.sock']
verify(old,state['image'],state['containerId'],True)
image=inspect(manifest['image']);assert image['Id']==manifest['image'] and image['Config']['User']=='10001:10001'
assert not any(x['Name']=='/'+rollback for x in json.loads(docker('inspect',state['containerId']))),'Rollback name must differ'
exists=subprocess.run(['/usr/bin/docker','--host','unix:///var/run/docker.sock','inspect',rollback],env=clean,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);assert exists.returncode!=0,'Rollback name already exists'
root=pathlib.Path(v['Mountpoint']);assert root.is_dir() and not root.is_symlink()
def invariants():
 with sqlite3.connect('file:'+str(root/'data/main.db')+'?mode=ro',uri=True) as db:
  assert db.execute('SELECT instance_id,environment FROM _meos_instance').fetchall()==[(run,'production')]
  return preservation.fingerprint(db)
old_runtime=depot.inventory(root)
assert all(expected_runtime.get(n)==d for n,d in old_runtime.items() if n.startswith('migrations/')),'Applied migration changed or removed'
MIB=1024*1024
allocation=admission.get('largeVolume')
local_only=isinstance(allocation,dict) and allocation.get('backupMode')=='local-cold-copy'
def sync_directory(path):
 fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 try:os.fsync(fd)
 finally:os.close(fd)

def data_inventory():
 data=root/'data';data_info=data.lstat()
 assert stat.S_ISDIR(data_info.st_mode) and data_info.st_dev==root.stat().st_dev and not data.is_mount(),'Unsafe data root'
 files={};directories=[]
 for p in data.rglob('*'):
  info=p.lstat();key=str(p.relative_to(data))
  assert info.st_dev==data_info.st_dev and not p.is_mount(),'Unexpected data mount'
  if stat.S_ISDIR(info.st_mode):directories.append(key)
  else:
   assert stat.S_ISREG(info.st_mode) and info.st_nlink==1,'Unsafe data entry'
   files[key]=info.st_size
 return files,directories

def check_capacity():
 files,dirs=data_inventory()
 assert 'main.db' in files,'Missing regular database file'
 assert depot.inventory(root)==old_runtime,'Old runtime drifted after inspection'
 sizes={'dataBytes':sum(files.values()),'oldRuntimeBytes':sum((root/n).stat().st_size for n in old_runtime),
        'newRuntimeBytes':sum((runtime/n).stat().st_size for n in expected_runtime)}
 if 'largeVolume' not in admission:
  assert sum(sizes.values())<100*MIB,'Transition exceeds default 100 MiB allocation budget'
  entries=len(files)+len(dirs)
  reserve=256*MIB
 else:
  assert isinstance(allocation,dict) and set(allocation)=={
   'schema','ceilings','maxDataEntries','backupMode' if local_only else 'backupConfigSHA256','recoveryEvidence'},'Invalid large-volume admission'
  assert type(allocation['schema']) is int and allocation['schema']==1
  ceilings=allocation['ceilings']
  assert isinstance(ceilings,dict) and set(ceilings)==set(sizes)
  assert all(type(n) is int and 0<n<=512*MIB for n in ceilings.values()) and sum(ceilings.values())<=512*MIB,'Invalid large-volume ceilings'
  assert all(sizes[k]<=ceilings[k] for k in sizes),'Volume exceeds admitted component ceiling'
  entries=allocation['maxDataEntries']
  assert type(entries) is int and len(files)+len(dirs)<=entries<=4096,'Volume exceeds admitted entry ceiling'
  assert isinstance(allocation['recoveryEvidence'],str) and allocation['recoveryEvidence'].strip(),'Missing recovery evidence'
  # Expanded allocation does not admit a migration or origin change.
  assert {k:v for k,v in old_runtime.items() if k.startswith('migrations/')}=={
   k:v for k,v in expected_runtime.items() if k.startswith('migrations/')},'Large-volume transition requires identical migrations'
  with sqlite3.connect('file:'+str(root/'data/main.db')+'?mode=ro',uri=True) as db:
   assert db.execute('SELECT origin FROM _meos_deployment').fetchall()==[(state['origin'],)],'Large-volume transition requires unchanged sealed origin'
  sizes=ceilings
  reserve=5*1024*MIB
 # Aggregate coincident filesystems; include directory/metadata and journal slack.
 usage={}
 for path,needed in [(out.parent,sizes['dataBytes']+sizes['oldRuntimeBytes']+65536*(entries+len(old_runtime))+16*MIB),
                     (root,sizes['newRuntimeBytes']+65536*len(expected_runtime)+16*MIB)]:
  device=path.stat().st_dev
  free,total=usage.get(device,(shutil.disk_usage(path).free,0))
  usage[device]=(free,total+needed)
 assert all(free>=total+reserve for free,total in usage.values()),'Insufficient transition filesystem reserve'
 return files,dirs

check_capacity()
invariants() # Fail identity/preservation preflight before backup or stop.
backup_options={}
def check_local_policy():
 try:pathlib.Path('/etc/meos/backup.json').absolute().lstat()
 except FileNotFoundError:return
 raise AssertionError('Local-only admission conflicts with existing backup policy')
if local_only:
 check_local_policy()
elif allocation is not None:
 backup_config=secure('/etc/meos/backup.json',True)
 assert depot.digest(backup_config)==allocation['backupConfigSHA256'],'Backup policy differs from admitted policy'
 backup_options={'required_identity':(run,str(root),str(state_path))}
backup_guard=backup_tool.upgrade_guard(**backup_options);backup_receipt=backup_guard.__enter__()
atexit.register(backup_guard.__exit__,None,None,None)
check_capacity()
verify(inspect(name),state['image'],state['containerId'],True)
out.mkdir(mode=0o700);sync_directory(out.parent)
if allocation is not None and not local_only:save('verified-preupgrade-backup.json',backup_receipt)

save('before-state.json',state);save('before-manifest-reference.json',{'path':str(manifest_path),'sha256':hashlib.sha256(manifest_path.read_bytes()).hexdigest()})
units=out/'before-units';units.mkdir(mode=0o700)
if state['environment']=='production':
 for unit in ['meos-web.service','meos-web.socket','meos-backend.service']:
  source=pathlib.Path('/etc/systemd/system')/unit;secure(source);shutil.copy2(source,units/unit)
 for unit in ['meos-web.socket','meos-web.service','meos-backend.service']:command('/usr/bin/systemctl','stop',unit)
else:docker('stop','--time','20',state['containerId'])
verify(inspect(state['containerId']),state['image'],state['containerId'],False)
save('stopped.json',{'oldContainer':state['containerId'],'volume':state['volume']})
# No application process may hold this volume while copying/checking data.
assert not docker('ps','-q','--filter','volume='+state['volume']).strip(),'Another writer still has the volume'
for entry in ('server.sock','admin.sock'):
 try:(root/entry).lstat()
 except FileNotFoundError:continue
 raise RuntimeError(f'Leftover {entry} after shutdown; upgrade left the old runtime intact. '
                    'In production, recover via the prior pinned systemd units and use a fresh reviewed attempt.')
before=invariants();save('before-data-digests.json',before)
save('runtime-plan.json',{'before':old_runtime,'after':expected_runtime,'rollbackName':rollback})
files,dirs=check_capacity()
cold=out/'cold-data-copy'
shutil.copytree(root/'data',cold,symlinks=False)
digests={}
for name,size in files.items():
 source=root/'data'/name;copy=cold/name
 assert copy.stat().st_size==source.stat().st_size==size,'Cold-copy size changed'
 digests[name]=depot.digest(copy)
 assert digests[name]==depot.digest(source),'Cold-copy digest mismatch'
 with copy.open('rb') as f:os.fsync(f.fileno())
assert data_inventory()==(files,dirs),'Data changed during cold copy'
for directory in sorted(dirs,key=lambda name:len(pathlib.Path(name).parts),reverse=True):sync_directory(cold/directory)
sync_directory(cold)
if local_only:check_local_policy()
save('cold-copy.json',{'sourceVolume':state['volume'],'databasePreserved':True,'sha256':digests})
runtime_receipt=depot.stage(root,runtime,expected_runtime,out/'old-runtime');save('runtime-staged.json',runtime_receipt)
docker('rename',state['containerId'],rollback);save('renamed.json',{'oldContainer':state['containerId'],'rollbackName':rollback})
label='meos.'+('production.instance' if state['environment']=='production' else 'acceptance.run')
new_id=docker('create','--name',name,'--network','none','--read-only','--user','10001:10001','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','1200m','--pids-limit','128','--label','meos.environment='+state['environment'],'--label',label+'='+run,'--mount','type=volume,src='+state['volume']+',dst=/data','--tmpfs','/tmp:rw,noexec,nosuid,size=64m',manifest['image'],*old['Config']['Cmd']).decode().strip()
new_state={**state,'image':manifest['image'],'containerId':new_id};save('runtime-state.json',new_state);verify(inspect(new_id),manifest['image'],new_id,False)
docker('start',new_id)
# Docker's attached-volume mountpoint may exceed AF_UNIX's 108-byte limit.
# Pin the verified directory and use its short proc-fd alias, not a moved socket.
root_fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
class UDS(http.client.HTTPConnection):
 def connect(self):self.sock=socket.socket(socket.AF_UNIX);self.sock.settimeout(3);self.sock.connect('/proc/self/fd/'+str(root_fd)+'/server.sock')
deadline=time.monotonic()+60
while True:
 verify(inspect(new_id),manifest['image'],new_id,True)
 try:
  # Seal only the exact admitted operator origin after native migration.
  with sqlite3.connect('file:'+str(root/'data/main.db')+'?mode=rw',uri=True) as db:
   if db.execute("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='_meos_deployment'").fetchone()[0]==0:
    raise FileNotFoundError('Deployment migration not applied yet')
   assert db.execute('SELECT instance_id,environment FROM _meos_instance').fetchall()==[(run,'production')]
   origins=db.execute('SELECT origin FROM _meos_deployment').fetchall()
   if not origins:db.execute('INSERT INTO _meos_deployment VALUES(1,?)',(state['origin'],))
   else:assert origins==[(state['origin'],)],'Sealed deployment origin mismatch; hold web and reconcile'
  client=UDS(state['origin'].removeprefix('https://'),timeout=3)
  try:
   client.request('GET','/api/meos/v1/instance');response=client.getresponse();data=response.read(8193);assert response.status==200 and json.loads(data)=={'instanceId':run,'environment':'production'}
  finally:client.close()
  break
 except (FileNotFoundError,ConnectionRefusedError,TimeoutError):
  if time.monotonic()>deadline:raise RuntimeError('New backend readiness failed; rollback artifacts retained')
  time.sleep(.2)
os.close(root_fd)
# Inspect through the running container mount namespace, not image metadata.
loaded_root=pathlib.Path('/proc')/str(inspect(new_id)['State']['Pid'])/'root/data'
assert depot.inventory(loaded_root)==expected_runtime,'Running container sees wrong runtime bytes'
assert invariants()==before,'Persisted owner/domain rows changed during upgrade; hold web, reconcile cold copy'
save('receipt.json',{'status':'backend-upgraded-web-held','environment':state['environment'],'instanceId':run,'oldContainer':state['containerId'],'newContainer':new_id,'image':manifest['image'],'volume':state['volume'],'oldContainerPreserved':True,'coldCopyRetained':True,'ownerAndDomainRowsUnchanged':True,'mountVisibleRuntimeVerified':True,'bridgeCapabilityVerified':False,'runtimeFiles':expected_runtime,'oldRuntimePreserved':True,'state':str(out/'runtime-state.json')})
print(json.dumps({'status':'backend-upgraded-web-held','receipt':str(out/'receipt.json')}))
