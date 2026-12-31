# 历史改写锚点与证据复核说明（2026-12-31）

## 背景

2026-12-24 对 `main` 做过一次 `git filter-branch` 历史重写并 force push，旧历史 SHA 与当前 `main` 没有共同祖先（当前 root 与旧 root 不同）。Round 4–7 审计报告中的 `code_head` / `evidence_head`（例如 `d93c3e9`、`de53d23`）属于**旧历史**，`git merge-base --is-ancestor <old-sha> HEAD` 返回非 0 是预期结果，但不代表对象不存在。

旧历史与旧证据仍保存在本地：

| 本地 ref | 指向 | 说明 |
|---|---|---|
| `archive/pre-rewrite-main` | `997ab43` | `backup/pre-slim-20261224` 分支头（重写前历史，保留 917 个 `.gz` 等原始对象） |
| `archive/evidence-b8f9f1f` | `b8f9f1f` | 瘦身前的证据提交；含 `docs/audit` 下 176 个 JSON、741 张截图等 |
| `baseline/0.13.0-audit-20261231` | `b9d6a89` | 2026-12-31 把未提交的 0.13.0 生产基线固定为本地提交 |

> 这些标签仅存在于本机 `data2x` 仓库，尚未推送远端；`docs/audit` 下的 124 个 JSON 已恢复到当前工作树/提交（见 `RAW_EVIDENCE_REMOVED.md`）。

## 历史证据如何复核

1. 核对 Round 4–7 报告声明的旧 SHA：`git cat-file -t <old-sha>` 应为 `commit`；用 `git merge-base --is-ancestor <old-sha> archive/evidence-b8f9f1f` 判断它是否属于旧证据历史（而不是当前 `main`）。
2. 核对被恢复的 strict manifest / runlog / 结果 JSON：`git ls-files docs/audit '*.json'`，或从 `archive/evidence-b8f9f1f:docs/audit/<file>` 读取原始字节比对哈希。
3. 大型 trace（`.gz`）、批量截图、以及 Round 7 报告引用的 `frontend-screenshots-round7-final/**` 仍只在备份分支/本地 bundle 中，**当前 `main` 下无法按原路径 100% 复核**；需要完整旧证据时请使用备份分支或 `data2x-pre-slim-20261224.bundle`（已通过 `git bundle verify`）。
4. 对当前代码的行为验证请以当前 `main` + 新跑的测试为准，不要用重跑结果反推历史报告哈希。

## 未完成的映射

完整的「旧 SHA → 重写后 SHA」逐提交对照表尚未生成（旧历史与新历史没有共同祖先，需按提交主题/时间戳做启发式匹配，无法保证一一对应）。因此本文件只提供**可达的锚点 ref**，不伪造映射关系。
