import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {test} from 'node:test';

test('忽略但已跟踪的评审仍被拒绝，双语用户文档可公开',()=>{
  const directory=mkdtempSync(join(tmpdir(),'feronavi-website-boundary-'));
  try{
    execFileSync('git',['init','--quiet'],{cwd:directory});
    mkdirSync(join(directory,'src/content/docs/zh'),{recursive:true});
    writeFileSync(join(directory,'src/content/docs/zh/quick-start.mdx'),'用户安装指南');
    execFileSync('git',['add','src'],{cwd:directory});
    const check=()=>spawnSync(process.execPath,[resolve('scripts/check-public-docs.mjs')],{cwd:directory,encoding:'utf8'});
    assert.equal(check().status,0,'用户文档应通过');
    mkdirSync(join(directory,'.impeccable/review'),{recursive:true});
    writeFileSync(join(directory,'.gitignore'),'.impeccable/\n');
    writeFileSync(join(directory,'.impeccable/review/private.json'),'原始私有评审');
    execFileSync('git',['add','--force','.impeccable'],{cwd:directory});
    const result=check();assert.equal(result.status,1);assert.match(result.stderr,/\.impeccable\/review\/private\.json/);
  }finally{rmSync(directory,{recursive:true,force:true});}
});


test('根目录研发资料被忽略，新增公开用户指南仍可跟踪',()=>{
  const directory=mkdtempSync(join(tmpdir(),'feronavi-website-ignore-'));
  try{
    execFileSync('git',['init','--quiet'],{cwd:directory});
    writeFileSync(join(directory,'.gitignore'),readFileSync('.gitignore'));
    mkdirSync(join(directory,'src/content/docs/zh'),{recursive:true});
    mkdirSync(join(directory,'docs/reviews'),{recursive:true});
    writeFileSync(join(directory,'src/content/docs/zh/first-use.mdx'),'用户首次任务');
    writeFileSync(join(directory,'docs/reviews/private.md'),'研发评审');
    const check=(path: string)=>spawnSync('git',['check-ignore',path],{cwd:directory,encoding:'utf8'});
    assert.equal(check('src/content/docs/zh/first-use.mdx').status,1,'公开用户指南不能被忽略');
    assert.equal(check('docs/reviews/private.md').status,0,'研发评审保持本机忽略');
    execFileSync('git',['add','src'],{cwd:directory});
    assert.match(execFileSync('git',['ls-files'],{cwd:directory,encoding:'utf8'}),/first-use\.mdx/);
  }finally{rmSync(directory,{recursive:true,force:true});}
});


test('截图制作记录不能进入Git或实际站点，展示图片保持可用',()=>{
  const directory=mkdtempSync(join(tmpdir(),'feronavi-website-assets-'));
  try{
    execFileSync('git',['init','--quiet'],{cwd:directory});
    mkdirSync(join(directory,'public/screenshots'),{recursive:true});
    writeFileSync(join(directory,'public/screenshots/product.webp'),'public image');
    writeFileSync(join(directory,'public/screenshots/product.webp.json'),'private prompt');
    execFileSync('git',['add','public'],{cwd:directory});
    const check=(args:string[]=[])=>spawnSync(process.execPath,[resolve('scripts/check-public-docs.mjs'),...args],{cwd:directory,encoding:'utf8'});
    assert.equal(check().status,1,'Git中的制作记录必须被拒绝');
    execFileSync('git',['rm','--cached','public/screenshots/product.webp.json'],{cwd:directory});
    assert.equal(check().status,1,'未跟踪的public制作记录仍会进入Astro产物');
    rmSync(join(directory,'public/screenshots/product.webp.json'));
    assert.equal(check().status,0,'仅正式图片应通过');
    mkdirSync(join(directory,'dist/screenshots'),{recursive:true});
    writeFileSync(join(directory,'dist/screenshots/product.webp.json'),'private metadata');
    assert.equal(check(['--dist','dist']).status,1,'构建产物制作记录必须被拒绝');
    rmSync(join(directory,'dist/screenshots/product.webp.json'));
    writeFileSync(join(directory,'dist/index.html'),'.impeccable/asset-provenance/raw/private.png');
    assert.equal(check(['--dist','dist']).status,1,'构建正文私有路径必须被拒绝');
    writeFileSync(join(directory,'dist/index.html'),'<h1>Public guide</h1>');
    assert.equal(check(['--dist','dist']).status,0,'正常实际产物应通过');
  }finally{rmSync(directory,{recursive:true,force:true});}
});
