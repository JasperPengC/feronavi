// @vitest-environment node
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {expect,it} from "vitest";

it.each([{cleanupFails:false,arch:"amd64",engine:"x86_64"},{cleanupFails:true,arch:"amd64",engine:"x86_64"},{cleanupFails:false,arch:"arm64",engine:"aarch64"}])("首容器前失败也清自己项目，清理失败单独保留 $arch/$cleanupFails", ({cleanupFails,arch,engine}) => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"feronavi-install-runner-")));
  try {
    const bin=join(root,"bin");mkdirSync(bin);mkdirSync(join(root,"scripts"));
    writeFileSync(join(root,"scripts/install.sh"),"fixture");
    writeFileSync(join(root,"compose.yaml"),'services:\n  app:\n    image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-app:${FERONAVI_VERSION:-0.4.1}\n  worker:\n    image: ghcr.io/${FERONAVI_GH_OWNER:-feronavi}/feronavi-app:${FERONAVI_VERSION:-0.4.1}\n');
    writeFileSync(join(bin,"git"),'#!/bin/sh\n[ "$1" = rev-parse ] && echo fixture-commit\nexit 0\n',{mode:0o755});
    writeFileSync(join(bin,"docker"),`#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_LOG"
case "$1" in
 image) case "$*" in *Os*) echo linux/${arch};; *) echo sha256:fixture;; esac;;
 info) echo linux/${engine};;
 run)
  parent=""; directory=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --volume) case "$2" in *:/verification) parent="\${2%:/verification}";; esac; shift;;
      --directory) directory="$2"; shift;;
    esac
    shift
  done
  destination="$parent/\${directory#/verification/}"
  /bin/mkdir -p "$destination"
  printf 'services: {}\\n' > "$destination/compose.yaml"
  printf 'APP_PORT=3000\\n' > "$destination/.env"
  exit 1;;
 compose) exit ${cleanupFails?2:0};;
 rm) exit 0;;
 ps) exit 0;;
 *) exit 0;;
esac
`,{mode:0o755});
    const log=join(root,"calls");
    const result=spawnSync(process.execPath,[resolve("scripts/e2e-guided-install.mjs"),"fixture/app:0.5.0","fixture/cli"],{cwd:root,encoding:"utf8",timeout:15000,env:{...process.env,PATH:`${bin}:${process.env.PATH}`,FIXTURE_LOG:log}});
    expect(result.status,result.stderr).toBe(1);
    const calls=readFileSync(log,"utf8");expect(calls).toMatch(/compose --project-name feronavi-[a-f0-9]{16} .* down --volumes --remove-orphans/u);expect(calls).toContain("rm -f feronavi-installer-client-");
    const evidence=join(root,".cache/v0.5.0/install-linux");const uuid=readdirSync(evidence)[0];
    const receipt=JSON.parse(readFileSync(join(evidence,uuid,"result.json"),"utf8")) as {failure:string;success:boolean;cleanupErrors:unknown[]};
    expect(receipt.failure).toContain("Linux 安装脚本未成功");expect(receipt.success).toBe(false);expect(receipt.cleanupErrors).toHaveLength(cleanupFails?1:0);
  } finally {rmSync(root,{recursive:true,force:true});}
});
