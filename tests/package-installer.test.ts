// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
describe("固定版本安装附件", () => {
  it.each(["output", "stage", "script", "archive", "checksum"])("拒绝已有输出 %s 链接，外部文件内容和权限保持", kind => {
    const root=realpathSync(mkdtempSync(join(tmpdir(),"feronavi-installer-links-")));
    try {
      mkdirSync(join(root,"scripts"));
      writeFileSync(join(root,"package.json"),JSON.stringify({version:"0.5.0"}));
      writeFileSync(join(root,"scripts/install.sh"),'DEFAULT_VERSION="0.4.1"\n');
      writeFileSync(join(root,"compose.yaml"),'image: app:${FERONAVI_VERSION:-0.4.1}\n');
      const output=join(root,"out"),external=join(root,"external"),sentinel=join(external,"sentinel");
      mkdirSync(external);writeFileSync(sentinel,"USER_SENTINEL",{mode:0o640});
      const stage=join(output,"feronavi-installer-0.5.0");
      if(kind==="output")symlinkSync(external,output);
      else {
        mkdirSync(output);
        if(kind==="stage")symlinkSync(external,stage);
        else if(kind==="script"){mkdirSync(stage);symlinkSync(sentinel,join(stage,"install.sh"));}
        else symlinkSync(sentinel,join(output,"feronavi-installer-0.5.0.tar.gz"+(kind==="checksum"?".sha256":"")));
      }
      const mode=statSync(sentinel).mode;
      const result=spawnSync(process.execPath,[resolve("scripts/package-installer.mjs"),"--source-directory",root,"--output",output],{encoding:"utf8"});
      expect(result.status).not.toBe(0);expect(readFileSync(sentinel,"utf8")).toBe("USER_SENTINEL");
      expect(statSync(sentinel).mode).toBe(mode);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
  it("只定向收录安装文件，脚本/Compose版本一致且逐项哈希可核对", () => {
    const root=realpathSync(mkdtempSync(join(tmpdir(),"feronavi-installer-package-")));
    try {
      mkdirSync(join(root,"scripts"));mkdirSync(join(root,"docs"));
      writeFileSync(join(root,"package.json"),JSON.stringify({version:"0.5.0"}));
      writeFileSync(join(root,"scripts/install.sh"),'#!/bin/bash\nDEFAULT_VERSION="0.4.1"\necho "$DEFAULT_VERSION"\n');
      writeFileSync(join(root,"compose.yaml"),'services:\n  app:\n    image: ghcr.io/feronavi/feronavi-app:${FERONAVI_VERSION:-0.4.1}\n  db:\n    image: ghcr.io/feronavi/feronavi-db:${FERONAVI_DB_VERSION:-16-0.2.1}\n  cache:\n    image: ghcr.io/feronavi/feronavi-cache:${FERONAVI_CACHE_VERSION:-8-0.1.0}\n');
      writeFileSync(join(root,"docs/architecture.md"),"PRIVATE_PROCESS_SENTINEL");writeFileSync(join(root,".env"),"SECRET_SENTINEL");
      const output=join(root,"out");
      const result=spawnSync(process.execPath,[resolve("scripts/package-installer.mjs"),"--source-directory",root,"--output",output],{encoding:"utf8"});
      expect(result.status,result.stderr).toBe(0);
      const bundle=join(output,"feronavi-installer-0.5.0.tar.gz");expect(existsSync(bundle)).toBe(true);
      const entries=execFileSync("tar",["-tzf",bundle],{encoding:"utf8",env:{...process.env,LC_ALL:"C"}}).trim().split("\n");
      expect(entries).toContain("feronavi-installer-0.5.0/install.sh");expect(entries.some(path=>path.includes("docs")||path.includes(".env"))).toBe(false);
      const stage=join(output,"feronavi-installer-0.5.0");
      expect(readFileSync(join(stage,"install.sh"),"utf8")).toContain('DEFAULT_VERSION="0.5.0"');
      const compose=readFileSync(join(stage,"compose.yaml"),"utf8");expect(compose).toContain("FERONAVI_VERSION:-0.5.0");
      expect(compose).toContain("FERONAVI_DB_VERSION:-16-0.2.1");expect(compose).toContain("FERONAVI_CACHE_VERSION:-8-0.1.0");
      const manifest=JSON.parse(readFileSync(join(stage,"manifest.json"),"utf8")) as {version:string;platforms:string[];files:{path:string;sha256:string}[]};
      expect(manifest.version).toBe("0.5.0");
      expect(manifest.platforms).toEqual(["linux/amd64","linux/arm64"]);
      expect(readFileSync(join(stage,"README.txt"),"utf8")).toContain("Linux amd64 / arm64");
      for(const file of manifest.files)expect(createHash("sha256").update(readFileSync(join(stage,file.path))).digest("hex")).toBe(file.sha256);
      const sums=readFileSync(join(stage,"SHA256SUMS"),"utf8");expect(sums).toContain("manifest.json");
      expect(readFileSync(bundle+".sha256","utf8")).toContain(createHash("sha256").update(readFileSync(bundle)).digest("hex"));
      for(const file of ["install.sh","compose.yaml","README.txt","manifest.json"])expect(readFileSync(join(stage,file),"utf8")).not.toMatch(/PRIVATE_PROCESS_SENTINEL|SECRET_SENTINEL|latest/u);
    } finally {rmSync(root,{recursive:true,force:true});}
  });
});
