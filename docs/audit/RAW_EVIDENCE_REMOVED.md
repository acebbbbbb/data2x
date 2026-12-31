# 审计原始证据精简说明（2026-12-24）

为减小仓库体积，已将 `docs/audit` 下的原始大体积证据从仓库（含历史）移除：

| 类型 | 数量 | 体积 | 内容 |
|---|---:|---:|---|
| `*.gz` | 917 | 590.03 MB | 性能 trace、压缩运行日志 |
| `*.json` | 176 | 366.70 MB | 性能 trace、HTML/行为审计原始输出 |
| `*.zip` | 1 | 3.01 MB | 真实光标 trace 压缩包 |

保留：52 个 Markdown 报告（1.56 MB）、41 个 `.log` 摘要（0.42 MB）、10 个 `.mjs` 审计脚本（0.30 MB）、2 个 `.yml`（0.01 MB），合计 105 个文件约 2.3 MB。

说明：

- 审计结论以各 `*.md` 报告为准；原始 trace / 压缩日志 / 原始 JSON 不再随仓库分发，需要时用保留的脚本重新采集。
- 同日一并移除了 741 张批量 UI 截图；仅保留 `web/public/assets/lgd-environment.png`（运行时背景）和 `docs/screenshots/2026-12-19/` 的 16 张最新页面截图。
- 被移除的原始证据与截图仍在本地 `backup/pre-slim-20261224` 分支 / 本地备份 bundle 中保留，未上传 GitHub。

## 2026-12-31 部分恢复（合规审计 PT-03 整改）

- 已从备份提交 `b8f9f1f`（`backup/pre-slim-20261224` 祖先，另打本地标签 `archive/evidence-b8f9f1f`）恢复到当前工作树：`docs/audit` 下 **121 个** JSON（114 个体积 <200 KB 的 strict manifest / runlog / 测试与报告声明 / 结果 JSON，约 5.7 MB；外加 Round 7 的 7 个结果/证据 JSON，约 24.5 MB，合计约 30.2 MB）。`git ls-files docs/audit '*.json'` 可核对。
- 仍未随当前分支分发：其余 55 个大型性能 trace / 原始行为审计 JSON（约 334 MB）、917 个 `.gz` 压缩日志、741 张批量 UI 截图；它们只存在于本地备份分支/`bundle`。
- **重新运行脚本只能验证当前行为，不能替代历史报告的快照哈希**；历史证据链请在 `archive/evidence-b8f9f1f` / `archive/pre-rewrite-main` 上复核，详见 `docs/audit/COMMIT_REWRITE_MAP.md`。
- Round 7 报告引用的 21 张 `docs/audit/frontend-screenshots-round7-final/**` 截图不在 `b8f9f1f` 对象中（更早即已删除），仍为缺失项；当前 `main` 下报告路径存在率并非 100%。
