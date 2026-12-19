# Data2X 部署环境界面截图 · 2026-12-19

| 项目 | 值 |
| --- | --- |
| 部署地址 | <http://192.168.140.59:8787> |
| 服务版本 | Data2X v0.12.9（`GET /api/health` 的 `version`） |
| 采集时间 | 2026-12-19 23:21:47 +0800（Asia/Shanghai） |
| 视口 | 1440 × 900，DPR 1 |
| 登录身份 | `admin`（role=admin） |
| 浏览器 | Microsoft Edge 无头模式，Chrome DevTools Protocol |
| 机器可读清单 | [`manifest.json`](manifest.json)：16 页的标题、路由、大小、SHA-256 与采集校验 |

> 截图来自部署环境的真实页面，未改动业务数据或界面。页面里的统计数字是采集时点的快照。

## 采集范围与校验

一级导航的 14 个功能入口全部覆盖，另加登录页和「新建任务」设计器，共 16 张。
数据健康、运行监控、数据接口、推送设置、设置这几个页面有二级标签，本次每页取默认标签（刚打开页面时的状态）；子标签未逐张展开。

采集时通过 CDP 读取页面状态，结果记在 [`manifest.json`](manifest.json) 的 `checks` 里：

- 16/16 张完成加载，`document.readyState = complete`，一级标题与导航激活项一致；
- 16/16 张无加载中提示（loading 文本为空）、无 `role=alert` 错误条；
- 16/16 张无 JS 异常、无 console error、无失败网络请求；
- 16/16 张无横向溢出（`scrollWidth = clientWidth = 1440`）；
- 内容区 `.view` 是独立滚动容器，所以全部是 1440×900 的首屏视口截图，不是整页长图；
- `/notify`、`/settings` 的左侧导航已滚动到当前激活菜单（等同用户从侧栏点进去时的位置）。

## 主页面

### 概览 · `/`

![概览](01-dashboard.png)

## 数据资产

### 连接管理 · `/connections`

![连接管理](02-connections.png)

### 资产目录 · `/catalog`

![资产目录](03-catalog.png)

### 数据健康 · `/health`

![数据健康](04-data-health.png)

## 任务与运行

### 同步任务 · `/jobs`

![同步任务](05-jobs.png)

### 运行监控 · `/runs`

![运行监控](06-runs.png)

### 物化视图 · `/mv`

![物化视图](07-mv.png)

### 血缘 · `/lineage`

![血缘](08-lineage.png)

## 开发与服务

### 建模台 · `/modeling`

![建模台](09-modeling.png)

### 数据接口 · `/dataapi`

![数据接口](10-data-api.png)

### 指标 · `/metric-definitions`

![指标（语义层）](11-metrics.png)

## 治理与系统

### 数据质量 · `/quality`

![数据质量](12-quality.png)

### 推送设置 · `/notify`

![推送设置](13-notify.png)

### 设置 · `/settings`

![设置](14-settings.png)

## 补充界面

### 登录 · `/login`

![登录](00-login.png)

### 新建任务 · `/jobs/new`

![新建任务](15-job-designer.png)

## 采集时的页面状态

以下是截图当时页面上可见的空态，不是加载失败：

- **数据健康**：巡检对象 85（17 个 MV + 68 张表），异常 0 / 注意 0 / 正常 85。
- **运行监控**：今日表同步 100 成功 0 失败，今日视图同步 390 成功 2 失败；已加载 100 条。
- **血缘**：空态，页面提示「还没有构建过 dbt 项目（target/manifest.json 不存在）」。
- **建模台**：dbt 二进制就绪（READY），模型文件 0 个；物化视图依赖列表已显示。
- **数据接口**：1 个已发布接口「账单按地区汇总」（`billing_by_area`，`GET /open/billing_by_area`）。
- **指标（语义层）**：暂无指标。
- **数据质量**：0 个检查项，暂无执行结果。
- **推送设置**：1 条已启用渠道（企业微信群机器人），模板为默认文案。
- **设置**：默认「告警规则」标签，0 条规则；另有「备份」「权限」标签。
- **新建任务**：空白设计器，提示「任务名不能为空」，未填写或提交数据。
