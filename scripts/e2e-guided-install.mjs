/** Linux amd64/arm64 实际四服务验收；只清理随机项目自己的测试容器/卷，证据留本机。 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {runBoundedProcess} from './lib/bounded-process.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {resolve,join} from 'node:path';
const appImage=process.argv[2],cliImage=process.argv[3]??'feronavi-installer-test:docker-27.5.1';
if(!appImage)throw new Error('用法：node scripts/e2e-guided-install.mjs LOCAL_APP_IMAGE [LINUX_DOCKER_CLI_IMAGE]');
const native=process.env.INSTALL_TEST_NATIVE==='1';
if(native)assert.equal(process.platform,'linux','原生安装验收必须在 Linux 宿主机运行');
const runtimeVersion=process.env.INSTALL_TEST_VERSION??'0.5.0-development';
const uuid=randomUUID(),parent=resolve('.cache/v0.5.0/install-linux');
const evidence=join(parent,uuid),linuxDirectory=native?join(evidence,'installation'):`/verification/${uuid}/installation`;
const projectName='feronavi-'+createHash('sha256').update(linuxDirectory).digest('hex').slice(0,16);
const clientName='feronavi-installer-client-'+uuid;
let startedClient=false;
const output={kind:native?'direct Linux shell with Docker Engine; host type requires separate attestation':'real Linux container with host network and Docker Engine; not a native fresh Linux host trial',uuid,projectName,sourceCommit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),sourceDirty:execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim().length>0,appImage,cliImage:native?null:cliImage,runtimeVersion,success:false,resourceSamples:[]};
const docker=(args,options={})=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000,killSignal:'SIGKILL',...options});
const server=createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
const port=server.address().port;await new Promise(resolve=>server.close(resolve));
mkdirSync(evidence,{recursive:true,mode:0o700});
let compose=readFileSync('compose.yaml','utf8').replace(/image: ghcr\.io\/\$\{FERONAVI_GH_OWNER:-feronavi\}\/feronavi-app:\$\{FERONAVI_VERSION:-[^}]+\}/g,`image: ${appImage}`);
for(const [component,variable] of [['db','INSTALL_TEST_DB_IMAGE'],['cache','INSTALL_TEST_CACHE_IMAGE']]){
  if(process.env[variable]){
    assert.match(process.env[variable],/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$/u);
    compose=compose.replace(new RegExp(`image: ghcr\\.io/\\$\\{FERONAVI_GH_OWNER:-feronavi\\}/feronavi-${component}:\\$\\{[^}]+\\}`),`image: ${process.env[variable]}`);
  }
}
assert.equal((compose.match(new RegExp(`image: ${appImage.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}`,'g'))??[]).length,2);
writeFileSync(join(evidence,'candidate.yaml'),compose,{mode:0o600});
output.engine=docker(['info','--format','{{.OSType}}/{{.Architecture}}']).trim();
const enginePlatform=output.engine.replace('/x86_64','/amd64').replace('/aarch64','/arm64');
assert.ok(['linux/amd64','linux/arm64'].includes(enginePlatform),'需要 Linux amd64/arm64 引擎');
const appPlatform=docker(['image','inspect',appImage,'--format','{{.Os}}/{{.Architecture}}']).trim();assert.equal(appPlatform,enginePlatform);
output.platform=appPlatform;
output.appDigest=docker(['image','inspect',appImage,'--format','{{.Id}}']).trim();
if(!native)output.cliDigest=docker(['image','inspect',cliImage,'--format','{{.Id}}']).trim();
const started=Date.now();
try {
  const command=['run','--pull=never','--name',clientName,'--label','feronavi.test.fixture=true','--network','host',
    '--volume','/var/run/docker.sock:/var/run/docker.sock','--volume',`${parent}:/verification`,
    '--volume',`${resolve('scripts/install.sh')}:/source/install.sh:ro`,cliImage,
    'bash','/source/install.sh','install','--directory',linuxDirectory,'--version',runtimeVersion,'--port',String(port),
    '--compose-file',`/verification/${uuid}/candidate.yaml`,'--skip-pull','--yes','--wait-seconds','300'];
  const nativeCommand=[resolve('scripts/install.sh'),'install','--directory',linuxDirectory,'--version',runtimeVersion,'--port',String(port),
    '--compose-file',join(evidence,'candidate.yaml'),'--skip-pull','--yes','--wait-seconds','300'];
  startedClient=!native;
  const installation=runBoundedProcess(native?'bash':'docker',native?nativeCommand:command,{timeoutMs:360000});
  let sampling=false;
  const sampler=setInterval(()=>{
    if(sampling)return;sampling=true;
    try{
      const ids=docker(['ps','--filter',`label=com.docker.compose.project=${projectName}`,'--format','{{.ID}}']).trim().split('\n').filter(Boolean);
      if(ids.length)output.resourceSamples.push({seconds:(Date.now()-started)/1000,values:docker(['stats','--no-stream','--format','{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}',...ids]).trim().split('\n')});
    }catch{ /* 资源采样不足不伪装为最低硬件验收。 */ }
    finally{sampling=false;}
  },5000);
  let status;
  try{
    const result=await installation;status=result.code;output.timedOut=result.timedOut;
    writeFileSync(join(evidence,'install.log'),result.output,{mode:0o600});
  }finally{clearInterval(sampler);}
  output.installStatus=status;output.seconds=(Date.now()-started)/1000;
  assert.equal(output.timedOut,false,'Linux 安装超时；已终止本轮安装进程组');
  assert.equal(status,0,'Linux 安装脚本未成功；有限诊断与失败日志已保留');
  output.linux=native?execFileSync('uname',['-srm'],{encoding:'utf8'}).trim():docker(['run','--rm','--pull=never','--entrypoint','uname',cliImage,'-srm']).trim();
  output.composeVersion=docker(native?['compose','version','--short']:['run','--rm','--pull=never',cliImage,'docker','compose','version','--short']).trim();
  const health=await fetch(`http://127.0.0.1:${port}/health`,{signal:AbortSignal.timeout(15000)});assert.equal(health.status,200);
  const setup=await fetch(`http://127.0.0.1:${port}/setup`,{signal:AbortSignal.timeout(15000)});assert.equal(setup.status,200);
  const setupState=await fetch(`http://127.0.0.1:${port}/api/v1/setup/state`,{signal:AbortSignal.timeout(15000)});assert.equal(setupState.status,200);
  assert.equal((await setupState.json()).initialized,false);
  const report=readFileSync(join(evidence,'installation/diagnostics.txt'),'utf8');
  for(const service of ['app','worker','db','cache'])assert.match(report,new RegExp(`${service}  running  healthy  0`));
  assert.ok(!/DB_PASSWORD|DATABASE_URL|POSTGRES_PASSWORD/.test(report));
  output.success=true;output.endpointStatus={health:200,setup:200,setupInitialized:false};
} catch(error){output.failure=error.message;process.exitCode=1;console.log(JSON.stringify({success:false,evidence,failure:error.message}));}
finally{
  // 仅打印白名单状态，不将原始安装日志、环境变量或业务内容写入 CI 输出。
  if(!output.success){
    const diagnostic=join(evidence,'installation/diagnostics.txt');
    if(existsSync(diagnostic))output.serviceStates=readFileSync(diagnostic,'utf8').split('\n')
      .filter(line=>/^(app|worker|db|cache) {2}[a-z-]+ {2}[a-z-]+ {2}(?:[0-9]+|unknown)$/u.test(line));
  }
  writeFileSync(join(evidence,'result.json'),JSON.stringify(output,null,2),{mode:0o600});
  // 必须先保存本机证据，再仅清理自己的随机项目。
  const config=join(evidence,'installation/compose.yaml'),env=join(evidence,'installation/.env');
  const cleanupErrors=[];
  if(existsSync(config)&&existsSync(env)){
    try{docker(['compose','--project-name',projectName,'--project-directory',join(evidence,'installation'),'--env-file',env,'-f',config,'down','--volumes','--remove-orphans']);}
    catch(error){cleanupErrors.push({action:'compose down for owned fixture',status:error.status??null});}
  }
  if(startedClient){
    try{docker(['rm','-f',clientName]);}catch(error){cleanupErrors.push({action:'remove owned fixture client',status:error.status??null});}
  }
  output.cleanupErrors=cleanupErrors;
  if(cleanupErrors.length){output.success=false;process.exitCode=1;}
  writeFileSync(join(evidence,'result.json'),JSON.stringify(output,null,2),{mode:0o600});
  console.log(JSON.stringify({success:output.success,evidence,seconds:output.seconds,scope:output.kind,cleanupErrors,services:4,
    failure:output.failure??null,installStatus:output.installStatus??null,timedOut:output.timedOut??false,platform:output.platform,
    serviceStates:output.serviceStates??[]}));
}
