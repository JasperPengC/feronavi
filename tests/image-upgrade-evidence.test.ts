import {execFileSync} from "node:child_process";
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {writeComposeOverride} from "../scripts/lib/image-upgrade-evidence.mjs";

it("切换镜像时磁盘写入失败不破坏仍用于清理的Compose配置",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"feronavi-upgrade-compose-"));
  const path=join(directory,"source.json");const original='{"services":{"app":{"image":"previous"}}}';
  writeFileSync(path,original);
  try {
    // 全盘写满不可用于共享机器；仅在真实临时文件写入部分字节后注入ENOSPC。
    await expect(writeComposeOverride(path,{services:{app:{image:"candidate"}}},async target=>{
      writeFileSync(target,'{"services":');throw Object.assign(new Error("disk full"),{code:"ENOSPC"});
    })).rejects.toMatchObject({code:"ENOSPC"});
    expect(readFileSync(path,"utf8")).toBe(original);
    expect(readdirSync(directory)).toEqual(["source.json"]);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

it("镜像预检失败仍保存独立回执，重复运行不覆盖前一次证据",()=>{
  const output=mkdtempSync(join(tmpdir(),"feronavi-upgrade-evidence-"));
  try {
    for(let run=0;run<2;run++){
      expect(()=>execFileSync(process.execPath,["scripts/accept-image-upgrade.mjs"],{
        env:{...process.env,UPGRADE_IMAGE_OUT:output,UPGRADE_FROM_IMAGE:"feronavi-test-missing:image",DEPLOY_IMAGE:"feronavi-test-missing:candidate"},
        stdio:"pipe",timeout:30_000,
      })).toThrow();
    }
    const directories=readdirSync(output,{withFileTypes:true}).filter(entry=>entry.isDirectory());
    expect(directories).toHaveLength(2);
    for(const entry of directories){
      const report=JSON.parse(readFileSync(join(output,entry.name,"report.json"),"utf8"));
      expect(report.failure).toBeTruthy();
      expect(report.cleanup).toEqual([]);
      expect(report.previousImage).toBe("feronavi-test-missing:image");
    }
  } finally {rmSync(output,{recursive:true,force:true});}
},70_000);
