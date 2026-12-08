// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
const script = resolve("scripts/install.sh");
// 只暴露安装器和安全用例需要的基础命令；移除模拟工具后不能再命中宿主机的 Docker、ss 或 lsof。
const shellTools = ["awk", "basename", "cat", "chmod", "cut", "df", "dirname", "env", "mkdir", "od", "rmdir", "sha256sum", "shasum", "sleep", "touch", "tr"].flatMap(name => {
  const path = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(directory => join(directory, name)).find(existsSync);
  return path ? [{name, path}] : [];
});
let root: string, directory: string, bin: string, shellBin: string, compose: string, log: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "feronavi-install-test-")));directory = join(root, "installation with spaces");
  bin = join(root, "bin");mkdirSync(bin);log = join(root, "docker-calls");compose = join(root, "candidate.yaml");
  shellBin = join(root, "shell-bin");mkdirSync(shellBin);
  // 使用真实绝对路径执行，保留 macOS shasum 所需的原始脚本位置。
  for (const {name, path} of shellTools) writeFileSync(join(shellBin, name), `#!/bin/sh\nexec '${path}' "$@"\n`, {mode:0o755});
  writeFileSync(compose, "services:\n  app: {image: fixture/app:0.5.0}\n  worker: {image: fixture/app:0.5.0}\n  db: {image: fixture/db:16-0.2.1}\n  cache: {image: fixture/cache:8-0.1.0}\n");
  writeFileSync(join(bin, "uname"), '#!/bin/sh\ncase "$1" in -s) echo "${FAKE_OS:-Linux}";; -m) echo "${FAKE_ARCH:-x86_64}";; esac\n', {mode:0o755});
  writeFileSync(join(bin, "ss"), '#!/bin/sh\nif [ "$FAKE_PORT_BUSY" = 1 ]; then echo LISTEN; fi\n', {mode:0o755});
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  info) [ "$FAKE_MODE" = engine-fail ] && exit 1; echo "linux|\${FAKE_ENGINE_ARCH:-x86_64}"; exit 0;;
  image) echo "\${FAKE_IMAGE_PLATFORM:-linux/amd64}"; exit 0;;
  compose)
    command=""
    for arg in "$@"; do case "$arg" in version|config|pull|up|ps) command="$arg"; break;; esac; done
    case "$command" in
      version) echo 2.32.0;;
      config) case "$*" in *--services*) printf '%s\\n' app worker db cache;; *--images*) printf '%s\\n' fixture/app:0.5.0 fixture/db:16-0.2.1 fixture/cache:8-0.1.0;; *) exit 0;; esac;;
      pull) [ "$FAKE_MODE" = pull-fail ] && { echo 'RAW_SECRET_PASSWORD business-body' >&2; exit 1; }; exit 0;;
      up) [ "$FAKE_MODE" = up-fail ] && exit 1; exit 0;;
      ps)
        case "$FAKE_MODE" in
          unhealthy) printf '%s\\n' 'app|running|unhealthy|0' 'worker|running|healthy|0' 'db|running|healthy|0' 'cache|running|healthy|0';;
          missing-worker) printf '%s\\n' 'app|running|healthy|0' 'db|running|healthy|0' 'cache|running|healthy|0';;
          sensitive-status) printf '%s\\n' 'app|RAW_SECRET_PASSWORD|business-body|RAW_TOKEN' 'worker|running|healthy|0' 'db|running|healthy|0' 'cache|running|healthy|0';;
          *) printf '%s\\n' 'app|running|healthy|0' 'worker|running|healthy|0' 'db|running|healthy|0' 'cache|running|healthy|0';;
        esac;;
      *) exit 1;;
    esac;;
  *) exit 1;;
esac
`, {mode:0o755});
});
afterEach(() => rmSync(root, {recursive:true,force:true}));
function run(args: string[], env: Record<string,string> = {}) {
  return spawnSync("/bin/bash", [script,...args], {encoding:"utf8",timeout:12000,
    env:{...process.env,LC_ALL:"C",PATH:`${bin}:${shellBin}`,FAKE_DOCKER_LOG:log,...env}});
}
const options = () => ["--directory",directory,"--version","0.5.0","--port","43050","--compose-file",compose];
describe("固定版本安装与只读诊断", () => {
  it("目录取锁期间外部新增文件时停止，文件/权限不变且清掉自己的锁", () => {
    writeFileSync(join(bin,"mkdir"),'#!/bin/sh\n/bin/mkdir "$@" || exit $?\nfor arg in "$@"; do case "$arg" in */.feronavi-installing) /bin/chmod 755 "$(dirname "$arg")"; printf USER_SENTINEL > "$(dirname "$arg")/foreign-file";; esac; done\n',{mode:0o755});
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).not.toBe(0);expect(readFileSync(join(directory,"foreign-file"),"utf8")).toBe("USER_SENTINEL");
    expect(statSync(directory).mode&0o777).toBe(0o755);expect(readdirSync(directory)).toEqual(["foreign-file"]);
    expect(readFileSync(log,"utf8")).not.toMatch(/pull|up -d/u);
  });
  it.each([{code:1,error:"lsof: cannot inspect sockets"},{code:2,error:""}])("lsof 工具错误报告端口未知，不写配置 %j", ({code,error}) => {
    rmSync(join(bin,"ss"));
    writeFileSync(join(bin,"lsof"),`#!/bin/sh\nprintf '%s' '${error}' >&2\nexit ${code}\n`,{mode:0o755});
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/端口检查未知/u);expect(existsSync(directory)).toBe(false);
  });
  it("lsof 无匹配且无诊断时可检查，不创建配置", () => {
    rmSync(join(bin,"ss"));writeFileSync(join(bin,"lsof"),'#!/bin/sh\nexit 1\n',{mode:0o755});
    expect(run(["check",...options()]).status).toBe(0);expect(existsSync(directory)).toBe(false);
  });
  it("缺少 ss 和 lsof 时报告端口未知，不创建目录或配置", () => {
    rmSync(join(bin,"ss"));
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/端口检查未知/u);expect(existsSync(directory)).toBe(false);
  });
  it("帮助跨平台可读，不启动 Docker 或创建目录", () => {
    const result=run(["--help"],{FAKE_OS:"Darwin"});
    expect(result.status).toBe(0);expect(result.stdout).toMatch(/check.*install.*diagnose/su);
    expect(existsSync(directory)).toBe(false);expect(existsSync(log)).toBe(false);
  });
  it.each([["mystery"],["check","--bad"],["check","--port","0"],["check","--port","65536"],["check","--port","999999999999999999"],["check","--version","latest"],["check","--version","0.5.0;touch hacked"],["check","--directory"]])("非法命令/参数先拒绝且不写入 %j", args => {
    expect(run(args).status).not.toBe(0);expect(existsSync(directory)).toBe(false);expect(existsSync(log)).toBe(false);
  });
  it.each([{FAKE_OS:"Darwin"},{FAKE_ARCH:"armv7l"},{FAKE_ENGINE_ARCH:"riscv64"},{FAKE_MODE:"engine-fail"},{FAKE_PORT_BUSY:"1"}])("前置环境失败不创建安装配置 %j", env => {
    expect(run(["install",...options(),"--yes"],env).status).not.toBe(0);expect(existsSync(directory)).toBe(false);
    if(existsSync(log))expect(readFileSync(log,"utf8")).not.toMatch(/pull|up -d/u);
  });
  it.each(["aarch64", "arm64"])("Linux %s 引导安装接受 ARM64 引擎与镜像", arch => {
    const result=run(["install",...options(),"--skip-pull","--yes"],{FAKE_ARCH:arch,FAKE_ENGINE_ARCH:arch,FAKE_IMAGE_PLATFORM:"linux/arm64"});
    expect(result.status,result.stderr).toBe(0);expect(result.stdout).toContain("Linux arm64");
    expect(readFileSync(log,"utf8")).toContain("up -d --pull never");
  });
  it("ARM64 引擎拒绝混入 amd64 候选，且不写安装配置", () => {
    const result=run(["install",...options(),"--skip-pull","--yes"],{FAKE_ARCH:"aarch64",FAKE_ENGINE_ARCH:"aarch64",FAKE_IMAGE_PLATFORM:"linux/amd64"});
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/镜像.*架构/u);expect(existsSync(directory)).toBe(false);
    expect(readFileSync(log,"utf8")).not.toMatch(/pull|up -d/u);
  });
  it.each([".env","compose.yaml",".feronavi-installed","any-user-file"])("已有 %s 不覆盖，并提供升级入口", filename => {
    mkdirSync(directory);writeFileSync(join(directory,filename),"existing-user-data");
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).not.toBe(0);expect(result.stdout+result.stderr).toMatch(/UPGRADING/u);
    expect(readFileSync(join(directory,filename),"utf8")).toBe("existing-user-data");expect(readdirSync(directory)).toEqual([filename]);
  });
  it("check 全程只读；取消安装不创建目录", () => {
    expect(run(["check",...options()]).status).toBe(0);expect(existsSync(directory)).toBe(false);
    const cancelled=run(["install",...options()]);expect(cancelled.status).not.toBe(0);expect(existsSync(directory)).toBe(false);
  });
  it("缺少 Docker 时不创建目录或配置", () => {
    rmSync(join(bin,"docker"));
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/缺少 Docker/u);expect(existsSync(directory)).toBe(false);
  });
  it("候选只用本地镜像，启动也禁止再次拉取", () => {
    const result=run(["install",...options(),"--skip-pull","--yes"]);
    expect(result.status).toBe(0);
    const calls=readFileSync(log,"utf8");expect(calls).toContain("image inspect");
    expect(calls).toContain("up -d --pull never");expect(calls).not.toMatch(/compose.* pull\n/u);
  });
  it("全新安装固定版本/回环端口，四服务健康才成功且密码不输出", () => {
    const result=run(["install",...options(),"--yes"]);
    expect(result.status).toBe(0);expect(result.stdout).toMatch(/四.*健康/u);
    expect(existsSync(join(directory,".feronavi-installing"))).toBe(false);
    const env=readFileSync(join(directory,".env"),"utf8");expect(env).toContain("FERONAVI_VERSION=0.5.0");expect(env).toContain("APP_PORT=43050");
    const password=/DB_PASSWORD=([a-f0-9]{48})/u.exec(env)?.[1];expect(password).toBeTruthy();expect(result.stdout+result.stderr).not.toContain(password);
    const calls=readFileSync(log,"utf8");expect(calls).toContain("--project-directory "+directory);expect(calls).toContain("--env-file "+join(directory,".env"));
    expect(calls).not.toMatch(/down|--volumes|--remove-orphans/u);expect(readFileSync(join(directory,"compose.yaml"),"utf8")).toBe(readFileSync(compose,"utf8"));
    expect(run(["install",...options(),"--yes"]).status).not.toBe(0);expect(readFileSync(join(directory,".env"),"utf8")).toBe(env);
  });
  it.each(["pull-fail","up-fail","unhealthy","missing-worker","sensitive-status"])("%s 保留配置和有限诊断，不误报成功/复制原始输出", mode => {
    const result=run(["install",...options(),"--yes","--wait-seconds","1"],{FAKE_MODE:mode});
    expect(result.status).not.toBe(0);expect(result.stdout).not.toMatch(/安装成功/u);expect(existsSync(join(directory,".env"))).toBe(true);
    const report=readFileSync(join(directory,"diagnostics.txt"),"utf8");expect(report).toMatch(/app/u);
    expect(report+result.stdout+result.stderr).not.toMatch(/RAW_SECRET_PASSWORD|business-body|RAW_TOKEN/u);
    expect(readFileSync(log,"utf8")).not.toMatch(/down|logs|inspect.*Config|--volumes/u);
  });
  it("diagnose 使用 Compose 解析配置，不执行 .env 中的 shell 内容", () => {
    expect(run(["install",...options(),"--yes"]).status).toBe(0);
    const sentinel=join(root,"never-execute");writeFileSync(join(directory,".env"),`DB_PASSWORD=$(touch '${sentinel}')\nAPP_PORT=43050\nFERONAVI_VERSION=0.5.0\n`);
    const result=run(["diagnose","--directory",directory]);expect(result.status).toBe(0);expect(existsSync(sentinel)).toBe(false);
    expect(result.stdout+readFileSync(join(directory,"diagnostics.txt"),"utf8")).not.toContain("touch");
  });
  it("旧手工 Compose 目录不猜项目名或生成误导诊断", () => {
    mkdirSync(directory);writeFileSync(join(directory,".env"),"DB_PASSWORD=existing\nAPP_PORT=3000\n");writeFileSync(join(directory,"compose.yaml"),readFileSync(compose));
    const result=run(["diagnose","--directory",directory]);
    expect(result.status).not.toBe(0);expect(result.stderr).toMatch(/原.*Compose|UPGRADING/u);
    expect(existsSync(join(directory,"diagnostics.txt"))).toBe(false);
  });
});
