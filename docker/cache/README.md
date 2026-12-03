# 缓存镜像

`feronavi-cache:8-0.1.0` 基于固定摘要的官方 Valkey 8 Alpine 镜像，仅通过 Alpine 签名仓库更新系统软件包。保留 Valkey 二进制、官方入口、默认用户及 `/data` AOF 数据格式；Compose 继续使用 `noeviction` 和 AOF 持久化。

上游镜像与源码：https://github.com/valkey-io/valkey-container 、https://github.com/valkey-io/valkey 。Valkey 使用 BSD-3-Clause；系统软件的版权和许可证随上游镜像及 Alpine 包保留。本仓库的构建文件使用项目 AGPL-3.0-only 许可证，不改变上游软件许可证。

发布时运行三镜像完整 OS 漏洞扫描，所有 HIGH/CRITICAL 项（包括无修复版本）阻断。升级时保留缓存数据卷并随应用版本保存备份；禁止通过删除缓存卷绕过迁移或恢复错误。
