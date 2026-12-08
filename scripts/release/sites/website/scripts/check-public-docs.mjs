import {execFileSync} from 'node:child_process';
import {existsSync,readdirSync,readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
const args=process.argv.slice(2);
if(args.length && (args.length!==2 || args[0]!=='--dist'))throw new Error('用法：check-public-docs.mjs [--dist DIRECTORY]');
const forbiddenPath=(path)=>/^(?:docs\/|\.impeccable\/|\.cache\/|PRODUCT\.md$|DESIGN\.md$)/u.test(path)
  || /^(?:public\/)?screenshots\/.*\.(?:json|md|txt|log|map)$/u.test(path);
const privateReference=/(?:\.impeccable\/|docs\/superpowers\/|\.cache\/v0\.5\.0\/|\/Users\/[^/]+\/(?:Documents|\.codex)\/)/u;
const violations=[];
const tracked=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
violations.push(...tracked.filter(forbiddenPath).map(path=>`Git: ${path}`));
function inspect(directory,prefix='',checkReferences=false){
  for(const entry of readdirSync(directory,{withFileTypes:true})){
    const path=join(directory,entry.name),relative=prefix+entry.name;
    if(entry.isDirectory())inspect(path,relative+'/',checkReferences);
    else {
      if(entry.isSymbolicLink())violations.push(`符号链接不进入静态产物: ${relative}`);
      if(forbiddenPath(relative))violations.push(`静态文件: ${relative}`);
      if(checkReferences && /\.(?:html|json|js|css|map|txt|md)$/u.test(relative) && privateReference.test(readFileSync(path,'utf8')))violations.push(`私有制作路径: ${relative}`);
    }
  }
}
if(existsSync('public'))inspect('public','public/',true);
if(args.length){const directory=resolve(args[1]);if(!existsSync(directory)||!statSync(directory).isDirectory())throw new Error('实际构建目录不存在');inspect(directory,'',true);}
if(violations.length){console.error(`开发资料不能公开：\n${[...new Set(violations)].join('\n')}`);process.exitCode=1;}
else console.log('Git、静态来源与所选产物公开边界通过。');
