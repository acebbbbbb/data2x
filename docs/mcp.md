# 用 MCP 让 AI 调用 DATA2X

DATA2X 自带一个 MCP（Model Context Protocol）端点，Claude Desktop / Cursor / Cherry Studio 这类
支持 MCP 的客户端可以把它挂上来，直接用自然语言查连接、看表结构、预览建表语句、建/跑/停任务。

- 端点：`POST http://<data2x-host>:8787/mcp`（和网页同端口，不用另起进程、不用另开容器）
- 协议：JSON-RPC 2.0 over Streamable HTTP，**无状态、无会话、无 SSE**（GET 返回 405，客户端会自动回退成 POST）
- 协议版本：2024-11-05 / 2025-03-26 / 2025-06-18 都认，按客户端要的回
- 鉴权：复用现有的 API 密钥（`/api/keys` 里建），`Authorization: Bearer <key>`；也接受 `X-API-Key: <key>`
- **密钥管理仅管理员**：`/api/keys*` 全部要求管理员登录会话（未登录 401、非 admin 403）；只有管理员能签发
  `mcp:write`、`*`、空串（全部允许）这类高权限 / 敏感 scope。AI 只能使用管理员事先发好的 Key，不能自助建 Key。

## 1. 建一把密钥

**用管理员账号**登录网页 → 右上角 系统 → API 密钥 → 新建（`/api/keys` 的所有方法都是 admin-only：
未登录 401、editor / viewer 403）。明文只在新建成功的响应里出现一次，列表和用量接口不回显。

密钥的 `apis` 字段就是 MCP 的权限范围：

| apis 取值 | MCP 能做什么 | 谁能签发 / 修改 |
| --- | --- | --- |
| 留空 | 只读（查连接/表/字段/任务/运行记录、预览 DDL）；注意空 `apis` 在 `/open` 表示**全部接口允许**，所以仍属敏感 scope | 仅管理员 |
| `mcp` | 同上，只读 | 管理员 |
| `mcp:write` | 只读 + 写（建/改/删任务、跑任务、启停） | **仅管理员** |
| `*` | 同上，读写（`*` 只在 MCP 里是全权通配符，在 `/open` 不是） | **仅管理员** |
| 只有 `open:query` 之类 | 只读（`mcp` 不在列表里也能读，但没有写权限） | 管理员 |

写操作要求 `mcp:write` 或 `*`；只读密钥调写工具会直接报错，不会静默降级。
`scope_ok` 在 MCP handler 内独立、服务端校验，不依赖前端或 `/api/keys` 的签发校验。

## 2. 客户端配置

Claude Desktop（`claude_desktop_config.json`）：

```json
{
  "mcpServers": {
    "data2x": {
      "type": "http",
      "url": "http://192.168.140.59:8787/mcp",
      "headers": { "Authorization": "Bearer d2x_你的密钥" }
    }
  }
}
```

只想给 AI 读权限就建一把只读密钥；要让它自己建任务，再单独建一把 `mcp:write` 的。

## 3. 工具清单

| 工具 | 读/写 | 作用 |
| --- | --- | --- |
| `d2x_overview` | 读 | 平台总览：连接数/任务数/运行数/最近失败 |
| `d2x_list_connections` | 读 | 所有连接（hana / mysql / doris，不含口令） |
| `d2x_list_schemas` | 读 | 一个连接下的库清单 |
| `d2x_list_tables` | 读 | 一个库下的表（可 `q` 过滤） |
| `d2x_list_columns` | 读 | 一张表的字段、主键、可空、长度 |
| `d2x_column_map` | 读 | 每列『源类型 → Doris 类型』映射（HANA / MySQL 各一套规则） |
| `d2x_ddl_preview` | 读 | 给未保存的任务生成 Doris 建表语句（不执行） |
| `d2x_list_jobs` | 读 | 任务列表 |
| `d2x_get_job` | 读 | 一个任务的完整定义（含每张表的字段映射） |
| `d2x_job_ddl` | 读 | 已保存任务的建表语句 |
| `d2x_list_runs` | 读 | 运行记录（可按 job / status 过滤） |
| `d2x_get_run` | 读 | 一次运行的详情（每张表的行数、报错、时间线） |
| `d2x_run_job` | 写 | 立刻跑一轮（异步，返回 run_id） |
| `d2x_set_job_enabled` | 写 | 启用 / 停用任务（连带子任务） |
| `d2x_create_job` | 写 | 新建任务（多表、字段子集、是否自动建表） |
| `d2x_update_job` | 写 | 整体覆盖任务配置（表清单整体替换） |
| `d2x_delete_job` | 写 | 删除任务 |

工具返回都是 JSON 文本；出错的工具返回 `isError: true` + 中文原因（例如「缺少参数 job_id（整数）」）。

## 4. 典型调用流程

```
d2x_overview                      → 现在有多少任务在跑、最近炸了什么
d2x_list_connections              → 找到源（hana/mysql）和目标（doris）的连接 id
d2x_list_tables(schema=SRMDATA)   → 找到 SRM 的表
d2x_column_map(source_table=VBAK) → 看清 MySQL 类型怎么落到 Doris
d2x_ddl_preview(job=…)            → 看要建出来的表结构、KEY 模型、分桶
d2x_create_job(job=…)             → 建任务（enabled 建议先 false）
d2x_run_job(job_id=123)           → 立刻试跑
d2x_get_run(run_id=456)           → 看每张表成功/失败/行数
```

`d2x_create_job` 的 `tables[]` 里每张表一行，两个关键开关：

- `create_table: true` —— 目标表不存在时按源结构自动建表；`columns` 可以只选一部分列
- `create_table: false` —— 只写 Doris 已有的表；`columns[].dst` 必须写目标表的真实列名，
  `all_columns: true` 表示同名全同步

## 5. 手工验一下（curl）

```bash
# 握手
curl -s http://127.0.0.1:8787/mcp -H 'Authorization: Bearer d2x_xxx' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}'

# 看工具
curl -s http://127.0.0.1:8787/mcp -H 'Authorization: Bearer d2x_xxx' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# 调工具
curl -s http://127.0.0.1:8787/mcp -H 'Authorization: Bearer d2x_xxx' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"d2x_overview","arguments":{}}}'
```

## 6. 审计

参数名约定：连接 id 一律用 `connection_id`（`d2x_column_map` 也接受旧名 `source_connection_id`）；
`d2x_create_job` / `d2x_update_job` 的 `job` 对象直接用 REST 的 `JobIn` 字段名（`source_conn_id` 等）。

每次 `tools/call` 都会往 `mcp_audit` 写一行：时间、密钥 id/名称、工具名、是否写操作、
成功与否、耗时毫秒、参数（截前 4000 字符）、错误文本。

```sql
SELECT at, key_name, tool, write, ok, ms, error FROM mcp_audit ORDER BY id DESC LIMIT 50;
```

## 7. 已知边界

- 只有 tools，没有 resources / prompts / sampling；`listChanged=false`。
- 无 SSE 流式输出，长任务（例如跑一次全量）不会边跑边推，要轮询 `d2x_get_run`。
- 无状态：不存会话、不做 per-session 偏好，任何请求都必须自带密钥。
- `d2x_update_job` 是整体覆盖，不传的字段按默认值落库；只改启停请用 `d2x_set_job_enabled`。
- 密钥的每分钟配额、QPS、日配额和 `/open/*` 接口共用一套限流。
- `/open` 与 `/open/openapi.json` 同样要 API Key，且 Key 的 `apis` 要含 `_catalog`（无 Key 401、没有该
  scope 403）；`/open/{name}` 仍按 `apis` 精确匹配接口名。会话 Cookie 不能用于 `/open*`。
- `apis` 为空在 MCP 是只读，但在 `/open` 保留历史语义「不限制接口名」，所以空串、`mcp:write`、`*`
  只能由管理员签发；请坚持最小权限，给 AI 单独发只读 / 写 Key，不要复用对外接口 Key。
- 改 Key 的 `apis` / `enabled` / `expires_at` 也是管理员操作，且同样受高权限 scope 闸门约束。

## 8. 回归自检

```bash
cd data2x
DATA2X_AUDIT_BASE=http://127.0.0.1:8787 \
  DATA2X_AUDIT_READ_KEY=d2x_... \
  DATA2X_AUDIT_WRITE_KEY=d2x_... \
  PYTHONIOENCODING=utf-8 python tools/mcp_audit.py
```

27 条断言：握手与版本协商、工具清单与 JSON Schema、无密钥/错密钥 401、GET 405、通知 202、
未知方法 -32601、只读密钥越权被拒、column_map/ddl_preview、写密钥 create→get→list→delete、缺参数报中文原因。

写密钥那条会真建一个 `enabled=false` 的任务（目标表 `_audit_mcp_probe`），断言完立刻删除；
跑在生产实例前确认没有同名任务会被顺手删掉。

官方客户端交叉验证：用 `mcp` Python SDK 1.26.0（`streamablehttp_client` + `ClientSession`）连本端点，
`initialize` 返回 `serverInfo.name=data2x`、`protocolVersion=2025-06-18`，`list_tools` 17 个，
`call_tool` 正常，缺参数时以 `isError=true` + 中文原因返回（不是 JSON-RPC 层 error）。
