/** 维护者本机打包；安装用户只需要 Bash/Docker，不需要 Node。 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
const args=process.argv.slice(2);
let root=process.cwd(),output,requestedVersion;
for(let index=0;index<args.length;index++){
  const key=args[index];
  if(!['--source-directory','--output','--version'].includes(key)||!args[index+1])throw new Error('用法：package-installer.mjs [--source-directory PATH] [--output PATH] [--version X.Y.Z]');
  const value=args[++index];
  if(key==='--source-directory')root=resolve(value);
  else if(key==='--output')output=resolve(value);
  else requestedVersion=value;
}
const version=requestedVersion??JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
if(typeof version!=='string'||version.length>64||!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[A-Za-z0-9][A-Za-z0-9.-]*)?$/.test(version))throw new Error('安装附件必须使用固定发布版本');
output??=resolve(root,'.cache/installer',version);
const bundleName=`feronavi-installer-${version}`;
// 输出必须全新，包含悬空链接在内的已有路径均拒绝；不覆盖旧附件。
function rejectExisting(path){
  try{lstatSync(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  throw new Error('安装附件输出已存在；请选择全新输出目录');
}
rejectExisting(output);
for(let parent=dirname(output);;parent=dirname(parent)){
  try{const entry=lstatSync(parent);if(!entry.isDirectory()||entry.isSymbolicLink())throw new Error('输出父路径必须是实际目录');}
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(parent===dirname(parent))break;
}
const scriptSource=join(root,'scripts/install.sh'),composeSource=join(root,'compose.yaml');
for(const file of [scriptSource,composeSource])if(!lstatSync(file).isFile())throw new Error('安装源必须是普通文件');
let script=readFileSync(scriptSource,'utf8');
if(!/^DEFAULT_VERSION="[^"]+"$/m.test(script))throw new Error('安装脚本缺少固定版本标记');
script=script.replace(/^DEFAULT_VERSION="[^"]+"$/m,`DEFAULT_VERSION="${version}"`);
let compose=readFileSync(composeSource,'utf8');
if(!/FERONAVI_VERSION:-[0-9]/.test(compose))throw new Error('Compose 缺少平台固定版本默认值');
compose=compose.replace(/FERONAVI_VERSION:-[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?/g,`FERONAVI_VERSION:-${version}`);
const readme=`Feronavi ${version} 固定版本安装附件\n\n本附件包含 install.sh、compose.yaml、清单及 SHA-256 校验值。安装用户不需要 Node。\n支持的目标平台为 Linux amd64 / arm64（不含32位ARM）；先安装 Docker Engine 和 Compose。实际发布验收范围以该版本发布说明为准。\n\n先核对外层 tar.gz 的 .sha256 文件，再解包并在本目录运行：\n  sha256sum -c SHA256SUMS\n  bash install.sh check --directory "$PWD/feronavi"\n  bash install.sh install --directory "$PWD/feronavi"\n失败后：\n  bash install.sh diagnose --directory "$PWD/feronavi"\n\n默认端口3000，只绑定127.0.0.1；可用 --port 选择其他端口。\n脚本只创建全新安装，不自动升级，不提权安装 Docker，不删除数据卷。\n已有实例请先按项目公开的 UPGRADING.md 备份、升级或恢复。\n`;
mkdirSync(dirname(output),{recursive:true});mkdirSync(output,{mode:0o700});
const temporary=mkdtempSync(join(output,'.packaging-'));
const stage=join(temporary,bundleName);
try {
mkdirSync(stage,{mode:0o700});
writeFileSync(join(stage,'install.sh'),script);chmodSync(join(stage,'install.sh'),0o755);
writeFileSync(join(stage,'compose.yaml'),compose);writeFileSync(join(stage,'README.txt'),readme);
const sha=buffer=>createHash('sha256').update(buffer).digest('hex');
const paths=['install.sh','compose.yaml','README.txt'];
const files=paths.map(path=>{const data=readFileSync(join(stage,path));return{path,bytes:data.length,sha256:sha(data)};});
const components={platform:version,database:/FERONAVI_DB_VERSION:-([^}]+)/.exec(compose)?.[1]??null,cache:/FERONAVI_CACHE_VERSION:-([^}]+)/.exec(compose)?.[1]??null};
writeFileSync(join(stage,'manifest.json'),JSON.stringify({version,platforms:['linux/amd64','linux/arm64'],components,files},null,2)+'\n');
const checks=[...files,{path:'manifest.json',sha256:sha(readFileSync(join(stage,'manifest.json')))}];
writeFileSync(join(stage,'SHA256SUMS'),checks.map(file=>`${file.sha256}  ${file.path}`).join('\n')+'\n');
const archive=join(temporary,`${bundleName}.tar.gz`);
// 显式文件清单，拒绝把输出目录里后来加入的研发资料一起收录。
execFileSync('tar',['-czf',archive,'-C',temporary,...['install.sh','compose.yaml','README.txt','manifest.json','SHA256SUMS'].map(file=>`${bundleName}/${file}`)],{env:{...process.env,LC_ALL:'C',COPYFILE_DISABLE:'1'},stdio:'ignore'});
const archiveHash=sha(readFileSync(archive));
writeFileSync(archive+'.sha256',`${archiveHash}  ${bundleName}.tar.gz\n`);
const finalArchive=join(output,`${bundleName}.tar.gz`);
renameSync(stage,join(output,bundleName));renameSync(archive,finalArchive);renameSync(archive+'.sha256',finalArchive+'.sha256');
console.log(JSON.stringify({archive:finalArchive,version,sha256:archiveHash,files:checks.length+1}));
} finally {rmSync(temporary,{recursive:true,force:true});}
