# minas-webdav — PR #56 真实设备只读验收（0.5.0）

## 范围

- 触发：duhu2000/dsh-mcp-connector-registry#56 review 要求 trusted redacted real-device acceptance。
- 只读验收：`nas_stat`、`nas_ls`。未调用 `nas_probe`，未上传、下载、复制、移动或删除任何文件。
- 本报告把准备步骤与只读验收分开：先用 `nas_mkdir` 一次性创建了一个专用空目录（见「准备」；这是唯一写入，不改动任何已有文件），之后的验收调用全部只读。
- 这是贡献者（设备所有者授权）在真实设备上执行的运行证据，**不是**具名维护者的人工批准，也不替代维护者侧的 candidate record；不覆盖写入/删除路径、其它平台或 DSH Desktop UI。

## 运行环境（实际值）

- 时间：2026-12-20T07:27:40Z（只读复核；同日首次只读流程结果一致）。
- 执行者：agent（在本机代用户操作）；设备与凭据留在所有者本机。
- 被测构建：源码 commit `936a051`（PR #9 分支头；工作树与合并后的 `37ff956` / tag `v0.5.0` 一致，`git diff --stat 936a051 37ff956` 为空）。未单独执行 PyPI wheel 制品；CI/构建记录见 PR #9。
- 服务端入口：`python -m minas_webdav.mcp_server`，stdio。
- 客户端：Python 3.12.3；mcp 2.4.0；MCP 协议协商 2025-11-25；`tools/list` = 14 个工具。
- 设备：局域网内的真实小米智能存储（MINAS）设备（WebDAV 端点地址已脱敏）；mTLS 三件套由官方客户端导出（本机文件时间 2026-12-14）。
- 官方客户端版本：仓库 `docs/ENVIRONMENT.md` 实测基线为小米智能存储 1.0.10.237；Linux 侧没有官方客户端，无法在运行中读取其版本，故该版本号按基线标注而非本次独立读出。
- 认证：设备侧凭据来自设备/本机凭据文件；本报告不记录用户名、密码、证书私钥、设备 CN/UID、LAN 地址或原始请求头。

## 准备（一次性写入，不属于只读验收）

- 在 `/pool0/data` 下选定并创建了一个专用空目录（目录名与路径脱敏）。创建前 `nas_stat` 返回 PROPFIND 404；`nas_mkdir` 返回 `ok=true`（创建后 `is_dir=true, size=0`）。
- 该 `nas_mkdir` 是本次唯一写入调用；未修改、覆盖或删除任何已有文件/目录。只读验收使用这个空目录作为目标。

## 只读验收（2026-12-20T07:27:40Z）

| 步骤 | 工具 | 参数（脱敏） | 结果 |
|---|---|---|---|
| R1 | `nas_stat` | 专用空目录 | `ok=true`，`is_dir=true`，`size=0` |
| R2 | `nas_ls` | 专用空目录，`limit=50` | `ok=true`，`count=0`，`truncated=false` |
| R3 | `nas_stat` / `nas_ls` | 复核（新连接） | 同上：`is_dir=true`、`size=0`、`count=0`、`truncated=false` |

`tools/list` 摘要：14 个工具；只读为 `nas_ls` / `nas_stat` / `nas_tree` / `nas_find` / `nas_du` / `nas_df` / `nas_cat`；`nas_get` / `nas_put` / `nas_cp` / `nas_mv` / `nas_rm` 的 `destructiveHint=true`；`nas_probe` 为 `readOnlyHint=false`、`destructiveHint=false`、`idempotentHint=false`；`nas_mkdir` 为非破坏写入。以上注解由 `tests/test_mcp.py` 固定。

## 结论

- 只读路径验收：**pass**（真实设备，被测构建 936a051 / v0.5.0 tree，`nas_stat` + `nas_ls`，重复运行一致）。
- 未验证：写入/覆盖/移动/复制/删除/`nas_probe`、PyPI wheel 制品、DSH Desktop 市场安装、Windows 客户端路径、其它固件或客户端版本。
- 脱敏：本报告不含凭据、设备 CN/UID、LAN 地址、目录路径、原始响应、无关目录名或用户文件内容；仅保留计数/布尔值与提交标识。

## 未决（维护者侧）

- `candidates/records/minas-webdav.json` 与人工批准由维护者 `duhu2000` 按 CONTRIBUTING 补充（`review.decision` 不能由贡献者代填）；本报告可作 `runtimeAcceptance.reportUrl` 的验收依据（维护者补充 HTTPS 链接与 `reviewedBy`）。
- 如维护者要求写入/删除范围的具体授权，需另行取得用户对该范围的明确同意后单独验收，不在本次范围内。
