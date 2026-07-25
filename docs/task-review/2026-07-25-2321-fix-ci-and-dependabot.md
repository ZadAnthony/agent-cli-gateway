# task-review 2026-07-25 23:21

## 元数据

- 任务摘要：修复 main CI 并降低 Dependabot 噪声
- 产出文件（6 个）：
  - `.github/dependabot.yml`
  - `.github/workflows/ci.yml`
  - `src/process/runner.ts`
  - `src/state/store.ts`
  - `tests/process-runner.test.ts`
  - `tests/state-concurrency.test.ts`
- 变更规模：新增 244 行，删除 23 行

## 各 reviewer verdict 概览

| Reviewer | Verdict | Critical | Important | Minor |
|---|---|---:|---:|---:|
| 代码组 | Pass | 0 | 0 | 0 |
| 系统组 | Pass | 0 | 0 | 0 |
| 可观测组 | N/A | 0 | 0 | 0 |
| 文档组 | N/A | 0 | 0 | 0 |
| Codex 二审 | With fixes | 0 | 2 | 1 |

## 综合 verdict

**With fixes → Resolved**

没有触发一票否决。独立二审延迟返回后发现两个 important 和一个 minor，均已进入修复闭环。

## 详细问题清单

### Critical

无。

### Important

1. `tests/state-concurrency.test.ts` 移除 500ms 脆弱阈值后，不再验证运行时上界。
2. `StateStore.open()` 在加载 purge key 后固定目录失败时，没有立即清零密钥缓冲区。
3. Dependabot grouped PR 在 macOS 暴露 `signalGroup()` 的 `kill EPERM` 竞态。

### Minor

1. 目录验证与打开固定句柄之间仍存在一个初始化 TOCTOU 小窗口。

## 各 reviewer 完整报告

### 代码组

- Verdict：Pass。
- `src/state/store.ts` 通过持久打开目录描述符固定原目录对象，再以 `fstat` 和当前路径的 `lstat` 比较，修复 Linux 删除并重建目录时 inode 复用造成的漏检。
- 描述符在初始化失败和 `StateStore.close()` 两条路径中都被释放，未发现资源生命周期缺口。
- `tests/state-concurrency.test.ts` 直接验证 `busy_timeout=80`，并保留至少 60ms 的锁等待行为验证，移除了共享 CI runner 上不可靠的 500ms 墙钟上限。
- `.github/dependabot.yml` 对 npm 和 GitHub Actions 使用对称策略：常规更新只接收 minor/patch 并分组，安全更新单独分组。
- `.github/workflows/ci.yml` 继续使用完整 commit SHA 固定 Actions，并将 Node 20 运行时的 v4 Actions 人工升级到官方 v7。
- `src/process/runner.ts` 对 macOS 进程组信号的 `EPERM` 做受控降级：进程已退出时忽略，否则仅向已拥有的 leader PID 发送同一信号；`tests/process-runner.test.ts` 增加确定性回归。
- 新增性能成本仅为每个受信目录一个持久只读描述符，以及校验时每个目录一次 `fstat`。

### 系统组

- Verdict：Pass。
- 所有 E1-E8 与 F1-F5 维度均为 N/A；改动不影响 AI 行为、上下文大小、Hook、召回或 Claude Code 运行成本。
- 未触发一票否决。

### 可观测组

N/A - no observability scope。

### 文档组

N/A - no doc-affecting scope。Dependabot 配置和内部实现没有改变用户安装、MCP 接口或支持范围。

### Codex 二审

- Verdict：With fixes。
- 建议用有充分 CI 余量的运行时上界保留行为保证。
- 建议在 `StateStore.open()` 初始化失败时清零已经加载的 purge key，并保留原始异常。
- 建议在目录句柄打开后立即比较 `fstat(fd)` 与当前路径 `lstat`，闭合固定基线前的替换窗口。

## 修复处理

- 用户要求：全部修复。
- Implementer：
  - 增加 2 秒运行时上界；它远大于 80ms 配置和已观察到的 616ms runner 抖动，但仍能捕获默认 5 秒等待或额外重试。
  - 将 purge key 提升到初始化错误路径可见的作用域，错误时立即清零；数据库关闭错误不覆盖原始初始化错误。
  - 固定目录句柄后立即比较句柄和当前路径的设备/inode，并复核二者仍为真实目录。
  - 对已授权的进程组信号，`EPERM` 且 leader 仍存活时降级为同信号的 owned-leader 控制；leader 已退出时按竞态完成处理，其他错误继续 fail closed。
- Mini re-review：Pass。五个问题均 resolved，未发现新 critical 或 important。

## 验证证据

- `npm ci`：通过，使用锁文件中的 Vitest 3.2.7。
- `npm run verify`：72 个测试文件通过、4 个按设计跳过；1081 项测试通过、6 项按设计跳过。
- `npm audit`：0 vulnerabilities。
- `npm run pack:dry-run`：通过，150 个发布文件；本报告不在发布清单中。
- Dependabot YAML 结构解析：通过。
- 第一版远端 CI：macOS、Ubuntu、Gitleaks 三项均通过；同时发现并随后处理 Actions Node 20 deprecation 警告。
- Dependabot grouped PR：Ubuntu 与 Gitleaks 通过；macOS 暴露 `kill EPERM` 后新增定向回归。
- 进程控制 mini re-review：Pass；`EPERM` 降级不掩盖未授权错误，不会错误声称信号或整组关闭。
- GitHub 仓库设置：Dependabot Alerts 与 Security Updates 已启用；启用时开放漏洞告警为 0。
- `git diff --check`：通过。
- 本机未安装 Gitleaks；完整 Git 历史扫描留给 GitHub CI 的固定版本 Gitleaks job。

## 终态

- 最终判定：Resolved
- 备注：最终远端结论以修复提交后的 macOS、Ubuntu 与 Gitleaks jobs 为准。
