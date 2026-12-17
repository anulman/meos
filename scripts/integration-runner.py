# SPDX-License-Identifier: Apache-2.0
"""Trusted acceptance launcher. Inspect/review before running with sudo. No endpoint overrides."""
import os,pathlib,json,subprocess,shutil,sys,stat,tempfile,time,hashlib,fcntl,tarfile
from contextlib import contextmanager
from secrets import token_hex

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
EVIDENCE_LIMIT = 999_999
ARTIFACT_LIMIT = 64 * 1024 * 1024
PUBLIC_EVIDENCE = (
    'isolation-proof.json', 'integration-evidence.json', 'demo-evidence.json',
    'persistence-fixture.json', 'persistence-evidence.json',
    'production-path-evidence.json', 'access-browser-evidence.json',
    'calendar-browser-evidence.json',
)
PRIVATE_EVIDENCE = (
    'live-fixture.json', 'live-checks.json', 'proxy-live-checks.json',
    'mcp-live-checks.json',
)
RELEASE_EVIDENCE = {
    'accessBrowserEvidence': ('access-browser-evidence.json', 6),
    'browserEvidence': ('integration-evidence.json', 26),
    'productionPathEvidence': ('production-path-evidence.json', 4),
}


@contextmanager
def open_directory(parent_fd, name, *, optional=False):
    try:
        fd = os.open(name, DIR_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        if not optional:
            raise
        yield None
        return
    try:
        yield fd
    finally:
        os.close(fd)


def open_qualification(repo_fd):
    try:
        os.mkdir('.qualification', mode=0o755, dir_fd=repo_fd)
    except FileExistsError:
        pass
    fd = os.open('.qualification', DIR_FLAGS, dir_fd=repo_fd)
    info = os.fstat(fd)
    if info.st_uid not in (0, os.fstat(repo_fd).st_uid) or info.st_uid == 61001 or info.st_mode & 0o022:
        os.close(fd)
        raise ValueError('Qualification directory must not be writable by the test UID')
    return fd


def read_output(directory_fd, name, limit=EVIDENCE_LIMIT, *, optional=False):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)
    except FileNotFoundError:
        if optional:
            return None
        raise
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError(f'Unsafe qualification output: {name}')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError(f'Qualification output exceeds size limit: {name}')
        return data


def write_receipt(directory_fd, name, data):
    temporary = '.receipt-' + token_hex(16)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600, dir_fd=directory_fd)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory_fd)
        except FileNotFoundError:
            pass


def hash_client(directory_fd, prefix='', depth=0):
    if depth > 32:
        raise ValueError('Qualification client tree is too deep')
    artifacts = {}
    for name in os.listdir(directory_fd):
        info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            with open_directory(directory_fd, name) as child_fd:
                artifacts.update(hash_client(child_fd, prefix + name + '/', depth + 1))
        else:
            data = read_output(directory_fd, name, ARTIFACT_LIMIT)
            artifacts[prefix + name] = hashlib.sha256(data).hexdigest()
    return artifacts


def collect_outputs(sandbox_fd, qualification_fd, prefix, raw_mode, receipt):
    evidence = {}
    for name in PUBLIC_EVIDENCE:
        data = read_output(sandbox_fd, name, optional=True)
        if data is not None:
            evidence[name] = data
    with open_directory(sandbox_fd, 'private') as private_fd:
        for name in PRIVATE_EVIDENCE:
            data = read_output(private_fd, name, optional=True)
            if data is not None:
                if json.loads(data)['runId'] != receipt['runId']:
                    raise ValueError(f'Wrong qualification run ID: {name}')
                evidence[name] = data

    artifacts = {}
    with open_directory(sandbox_fd, 'dist', optional=True) as dist_fd:
        if dist_fd is not None:
            with open_directory(dist_fd, 'client', optional=True) as client_fd:
                if client_fd is not None:
                    artifacts = hash_client(client_fd)
    receipt['clientFiles'] = dict(sorted(artifacts.items()))
    receipt['clientArtifactDigest'] = hashlib.sha256(json.dumps(artifacts, sort_keys=True).encode()).hexdigest()
    if receipt['mode'] == 'release' and receipt['exitCode'] == 0:
        for field, (name, count) in RELEASE_EVIDENCE.items():
            payload = json.loads(evidence[name])
            if payload['runId'] != receipt['runId'] or payload['count'] != count:
                raise ValueError(f'Invalid release evidence: {name}')
            receipt[field] = payload

    for name, data in evidence.items():
        write_receipt(qualification_fd, prefix + name, data)
    write_receipt(qualification_fd, f'run-evidence-{raw_mode}.json', json.dumps(receipt, indent=2).encode())


def main():
 assert os.geteuid()==0
 uid_lock=os.open('/run/lock/meos-test-61001.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600);fcntl.flock(uid_lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 assert '61001' not in subprocess.check_output(['/usr/bin/ps','-eo','uid='],env={'PATH':'/usr/bin:/bin'},text=True).split(),'Dedicated test UID already active'
 repo=pathlib.Path(__file__).resolve().parents[1]
 raw_mode=sys.argv[1] if len(sys.argv)==2 else 'probe';calendar_candidate=raw_mode.startswith('calendar-');candidate=raw_mode.startswith('candidate-') or calendar_candidate;mode=raw_mode.removeprefix('candidate-').removeprefix('calendar-');assert mode in ['probe','build','browser','demo','checks','restart','production-smoke','native','proxy','mcp','release'];prefix='calendar-' if calendar_candidate else 'candidate-' if candidate else ''
 source=repo/('.qualification/release-calendar-acceptance' if calendar_candidate else '.qualification/release-hardened-acceptance') if candidate else repo.parent/'meos-backend'/'.qualification'
 r=json.loads((source/'runtime-launch.json').read_text());p=r['plan'];run=p['runId']
 assert len(run)==32 and all(c in '0123456789abcdef' for c in run)
 assert p['environment']=='acceptance' and p['network']=='none' and p['syntheticOnly'] is True
 assert p['volume']=='fresh-managed' and p['credentials']=='fresh-in-container' and p['identity']=='fresh-synthetic' and p['endpoint']=='container-unix-socket'
 if candidate:
  admission=json.loads((source/'admission.json').read_text());assert admission['status']=='approved-for-isolated-qualification' and admission['image']==p['image']
  endpoint=json.loads((source/'acceptance-endpoint.json').read_text());assert endpoint['origin']=='https://meos.aidans.computer' and endpoint['runtimeEnvironment']=='production'
 clean={'PATH':'/usr/bin:/bin'}
 def inspect(kind,name):return json.loads(subprocess.check_output(['docker','--host','unix:///var/run/docker.sock',kind,'inspect',name],env=clean))[0]
 name='meos-acceptance-'+run;c=inspect('container',name);v=inspect('volume',name+'-data')
 assert c['Id']==r['containerId'] and c['Image']==p['image'] and c['State']['Running']
 h=c['HostConfig'];assert h['NetworkMode']=='none' and h['ReadonlyRootfs'] and not h['Privileged'] and not h['Binds'] and not h['PortBindings'] and not h.get('VolumesFrom')
 assert set(c['NetworkSettings']['Networks'])=={'none'} and c['Config']['User']=='10001:10001'
 assert h['CapDrop']==['ALL'] and not h['CapAdd'] and h['SecurityOpt']==['no-new-privileges']
 assert not h['PidMode'] and h['IpcMode']=='private' and not h['Devices']
 for obj in [c['Config'],v]:assert obj['Labels']['meos.acceptance.run']==run and obj['Labels']['meos.environment']=='acceptance'
 assert v['Driver']=='local' and not v['Options']
 mounts=[m for m in c['Mounts'] if m['Type']!='tmpfs'];assert len(mounts)==1 and mounts[0]['Name']==v['Name'] and mounts[0]['Destination']=='/data'
 assert all(e.split('=')[0] in ['PATH','LANG','LC_ALL','SSL_CERT_FILE','SSL_CERT_DIR','RUST_LOG','XDG_CACHE_HOME'] for e in c['Config']['Env'])
 sock=pathlib.Path(v['Mountpoint'])/'server.sock';assert stat.S_ISSOCK(sock.lstat().st_mode)

 q=repo/'.qualification'
 with open_directory(None, repo) as repo_fd:
  q_fd=open_qualification(repo_fd)
 if mode=='restart':
  evidence=json.loads(read_output(q_fd,prefix+'integration-evidence.json'));assert evidence['runId']==run
  subprocess.run(['docker','--host','unix:///var/run/docker.sock','restart',c['Id']],env=clean,check=True,stdout=subprocess.DEVNULL)
  deadline=time.monotonic()+30
  while not sock.is_socket() and time.monotonic()<deadline:time.sleep(0.1)
  assert sock.is_socket()
 # Grant only this verified acceptance server socket to the dedicated test UID.
 subprocess.run(['/usr/bin/setfacl','-m','u:61001:rw',str(sock)],env=clean,check=True)
 sandbox_name='integration-'+token_hex(16)
 os.mkdir(sandbox_name,mode=0o700,dir_fd=q_fd)
 sandbox=q/sandbox_name
 sandbox_fd=os.open(sandbox_name,DIR_FLAGS,dir_fd=q_fd)
 write_receipt(q_fd,'last-sandbox-path.txt',str(sandbox).encode())
 # Copy only project source and public static assets. Never copy git metadata, host env, or private qualification trees.
 for part in ['src','backend','scripts','public','docs']+(['deployment'] if (repo/'deployment').is_dir() else []):
  assert not (repo/part).is_symlink() and all(not child.is_symlink() for child in (repo/part).rglob('*'));shutil.copytree(repo/part,sandbox/part)
 route=pathlib.Path('meals/api/web-route.mjs')
 assert all(not (repo/part).is_symlink() for part in [route,*route.parents])
 (sandbox/route).parent.mkdir(parents=True)
 shutil.copyfile(repo/route,sandbox/route)
 for part in ['package.json','pnpm-lock.yaml','tsconfig.json','vite.config.ts']:
  assert not (repo/part).is_symlink();shutil.copyfile(repo/part,sandbox/part)
 source_files=sorted(p for p in sandbox.rglob('*') if p.is_file());source_hashes={str(p.relative_to(sandbox)):hashlib.sha256(p.read_bytes()).hexdigest() for p in source_files};source_digest=hashlib.sha256(json.dumps(source_hashes,sort_keys=True).encode()).hexdigest()
 private=sandbox/'private';private.mkdir(exist_ok=True)
 if mode in ['production-smoke','release']:
  assert candidate
  (sandbox/'dist').mkdir()
  (private/'access-public').mkdir()
  (private/'calendar').mkdir()
  (private/'owner.json').write_text('{}')
  (private/'runtime.json').write_text(json.dumps({'origin':endpoint['origin'],'environment':'production','instanceId':run}))
 if mode=='restart':
  data=json.loads(read_output(q_fd,prefix+'persistence-fixture.json'));assert data['runId']==run;(private/'persistence-fixture.json').write_text(json.dumps(data))
 for part in ['acceptance-endpoint.json','synthetic-credentials.json']:
  data=json.loads((source/part).read_text());assert data['runId']==run
  (private/part).write_text(json.dumps(data));os.chmod(private/part,0o600)
 # Harmless backend-UID process models the /proc root/fd escape, with no secrets.
 decoydir=pathlib.Path(tempfile.mkdtemp(prefix='meos-proc-denial-',dir='/tmp'));os.chmod(decoydir,0o755)
 decoyfile=decoydir/'synthetic.txt';decoyfile.write_text('public synthetic isolation marker');os.chmod(decoyfile,0o644)
 decoy=subprocess.Popen(['/usr/bin/setpriv','--reuid=10001','--regid=10001','--clear-groups','/usr/bin/python3','-c','import os,time;fd=os.open('+repr(str(decoyfile))+',os.O_RDONLY);print(fd,flush=True);time.sleep(300)'],env=clean,stdout=subprocess.PIPE,text=True)
 decoyfd=int(decoy.stdout.readline());assert pathlib.Path('/proc/'+str(decoy.pid)+'/fd/'+str(decoyfd)).read_text()=='public synthetic isolation marker'
 (private/'isolation-decoy.json').write_text(json.dumps({'pid':decoy.pid,'fd':decoyfd,'path':str(decoyfile),'uid':10001}))
 for path in [sandbox,*sandbox.rglob('*')]:
  if not path.is_symlink():os.chown(path,61001,61001)
 node='/home/clawy/.local/share/mise/installs/node/24.19.0'
 deps=repo.parent/'meos'/'node_modules';assert deps.is_dir() and not deps.is_symlink()
 props={'PrivateNetwork':'yes','ProtectHome':'tmpfs','ProtectSystem':'strict','PrivateTmp':'yes','NoNewPrivileges':'yes','ProtectProc':'invisible','ProcSubset':'pid','TemporaryFileSystem':'/run /opt /work/node_modules/.vite-temp:mode=1777 /work/node_modules/.vite:mode=1777','InaccessiblePaths':'/mnt /var/lib /root -/etc/ssl/private -/etc/ssh','BindPaths':str(sandbox)+':/work','BindReadOnlyPaths':f'{sock}:/run/meos-acceptance-data/server.sock {deps}:/work/node_modules {node}:/opt/node /opt/playwright:/opt/playwright','MemoryMax':'1800M','TasksMax':'180','CapabilityBoundingSet':'CAP_SETUID CAP_SETGID CAP_SETPCAP','WorkingDirectory':'/work'}
 if mode=='mcp':
  audit=repo.parent/'meos-backend'/'.qualification/mcporter-audit';inventory=json.loads((repo/'backend/mcp-qualification-dependencies.json').read_text())
  assert hashlib.sha256((audit/'package-lock.json').read_bytes()).hexdigest()==inventory['lockSHA256']
  installed=json.loads((audit/'node_modules/.package-lock.json').read_text())['packages']
  assert set(installed)=={'node_modules/'+p['name'] for p in inventory['packages']}
  for package in inventory['packages']:
   assert package['license'] in ['MIT','ISC']
   key='node_modules/'+package['name'];archive=audit/'archives'/(hashlib.sha256(key.encode()).hexdigest()+'.tgz')
   assert hashlib.sha256(archive.read_bytes()).hexdigest()==package['sha256']
   with tarfile.open(archive) as tar:
    for item in tar:
     if not item.isfile():continue
     assert item.name.startswith('package/') and '..' not in pathlib.PurePosixPath(item.name).parts
     target=audit/key/item.name[len('package/'):]
     assert target.read_bytes()==tar.extractfile(item).read(),'Installed MCP dependency drift'
  props['BindReadOnlyPaths']+=' '+str(audit/'node_modules')+':/run/meos-mcporter/node_modules'
 if mode in ['production-smoke','release']:
  props['BindReadOnlyPaths']+=f' {sock}:/run/meos/backend.sock {private}/runtime.json:/run/meos/runtime.json {private}/owner.json:/run/meos/owner.json {private}/access-public:/run/meos/access-public {private}/calendar:/run/meos/calendar'
  props['BindPaths']+=f' {sandbox}/dist:/app'
 cmd=['systemd-run','--wait','--pipe','--collect']+[f'--property={k}={value}' for k,value in props.items()]+['/usr/bin/setpriv','--reuid=61001','--regid=61001','--clear-groups','--bounding-set=-all','/usr/bin/env','-i','PATH=/opt/node/bin:/usr/bin:/bin','HOME=/tmp','MEOS_ACCEPTANCE_RUN='+run,'/opt/node/bin/node','scripts/integration-harness.mjs',mode]
 try:
  result=subprocess.run(cmd,env=clean)
  assert decoy.poll() is None,'Decoy exited; proc denial is unproven'
 finally:
  decoy.terminate();decoy.wait(timeout=5)
 receipt={'runId':run,'mode':mode,'exitCode':result.returncode,'sourceDigest':source_digest,'sourceFiles':source_hashes,'sandbox':str(sandbox),'checkedAt':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
 collect_outputs(sandbox_fd,q_fd,prefix,raw_mode,receipt)
 sys.exit(result.returncode)


if __name__ == '__main__':
    main()
