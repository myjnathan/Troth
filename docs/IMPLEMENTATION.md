# 技术实施方案

> 2026-12-05 · **目标状态，非当前实现。**
> 原则：**抄现成的，不重写。** 主体代码来自 dsh-ee（Apache-2.0），我们只做它没有的部分。
>
> **⚠️ 状态：待修订（2026-12-05）**
> 本文写于用户需求分析之前。**在 `docs/USER-REQUIREMENTS.md` 的问题有答案前，不要按本文写代码。**
> 抄写清单本身仍然有效（dsh-ee 的代码质量与许可都核实过），但「要抄哪些」取决于产品需求，而产品需求还没定。

---

## 0. 前提

| 项 | 状态 |
|---|---|
| 许可证 | **Apache-2.0**（2026-12-05 决定）。dsh-ee 是 Apache-2.0，不能改成 MIT；归属写在 `NOTICE` |
| 薄服务端 | **已确认**。身份签发 / 审计收集 / 撤销 |
| 平台 | DSH `0.2.2-rc.5`（桌面运行时） |
| 存储 | 结构化用 `storageDomain`（KV 表）；检索用 `node:sqlite` + FTS5（**已验证**：FTS5 ✅ trigram ✅ SQLite 3.50.2） |

**为什么抄 dsh-ee**：同一技术底座、同一交付问题、已发布、代码质量高、许可兼容。它自己就用 `node:sqlite` + FTS5（`dsh-session-query-sqlite`，零原生依赖），替我们验过这条路。

---

## 1. 我们与 dsh-ee 的分工

```mermaid
flowchart TB
  subgraph EE["dsh-ee 的地盘（我们不做）"]
    A1["能力中枢 · 微应用 · 工作台"]
    A2["npm 源"]
    A3["知识库 · 数据中台"]
    A4["模型网关 · MCP 网关"]
  end
  subgraph T["Troth 只做这一层"]
    B1["Agent 身份与委托"]
    B2["记忆与学习"]
    B3["后果分级与审批"]
    B4["「需要你」队列"]
    B5["审计 · 撤销 · 交接"]
    B6["跨 harness 接入"]
  end
  EE -.->|不复用| T
```

**dsh-ee 管「公司给你什么能力」，Troth 管「你这个 Agent 是谁、记得什么、替谁担责」。**

---

## 2. 仓库结构

```text
Troth/
├── LICENSE                    # Apache-2.0
├── NOTICE                     # dsh-ee 归属
├── README.md
├── docs/
│   ├── PHILOSOPHY.md
│   ├── BUSINESS-ARCHITECTURE.md
│   ├── ARCHITECTURE.md        # 架构（目标）
│   ├── IMPLEMENTATION.md      # 本文
│   ├── COMPLIANCE.md
│   └── CURRENT.md             # 实现开始后写「当前实现」
├── packages/
│   ├── plugin/                # DSH 插件（抄 dsh-plugin 子集 + 新增记忆/队列）
│   ├── sdk-local/             # 端侧 SDK（抄 sdk-local）
│   └── server/                # 薄服务端（抄 server 子集）
└── scripts/
```

---

## 3. 抄写清单

### 3.1 客户端插件 ← `dsh-ee/dsh-plugin/src/`

| 目标 | 源文件 | 大小 | 改动 |
|---|---|---|---|
| `packages/plugin/src/approval.ts` | `approval.ts` | 1.7 KB | **原样**。`tools/pre-execute` → ask + `describeArgs` 挑关键参数 |
| `packages/plugin/src/token.ts` | `token.ts` | 6.3 KB | 原样。凭据服务优先、文件兜底、**Windows 跳过 chmod** |
| `packages/plugin/src/device.ts` | `device.ts` | 3.4 KB | 原样 |
| `packages/plugin/src/http.ts` | `http.ts` | 1.7 KB | 原样 |
| `packages/plugin/src/config.ts` | `config.ts` | 1.8 KB | 改默认地址与配置项 |
| `packages/plugin/src/doctor.ts` | `doctor.ts` | 7.7 KB | 删掉能力中枢相关检查 |
| `packages/plugin/src/commands.ts` | `commands.ts` | 5.4 KB | 保留命令注册骨架，换成我们的命令 |
| `packages/plugin/src/i18n/` | `i18n/` | — | 保留机制，词典重写 |
| `packages/plugin/src/index.ts` | `index.ts` | 9.0 KB | **重点参考 `inject` 声明**——不声明新服务的可选依赖 |

**每个文件加头部注释**：来源仓库、源路径、做了哪些改动。

### 3.2 端侧 SDK ← `dsh-ee/extensions/sdk-local/src/`

| 目标 | 源文件 | 大小 | 价值 |
|---|---|---|---|
| `packages/sdk-local/src/index.ts` | `index.ts` | 10.4 KB | MCP stdio 服务、工具清单生成、`readOnly` 未标即视为写操作 |
| `packages/sdk-local/src/ee.ts` | `ee.ts` | 3.0 KB | **`POST /api/local/confirm` 写确认**与 **`POST /api/local/audit` 审计回报** |
| `packages/sdk-local/src/errors.ts` | `errors.ts` | 1.1 KB | 错误码纪律，内部异常不把堆栈交给模型 |
| `packages/sdk-local/src/web-signin.ts` | `web-signin.ts` | 5.3 KB | 系统浏览器登录取 cookie，本机 600 |
| `packages/sdk-local/src/cli.ts` + `bin.ts` | 同名 | 2.9 KB | `manifest` / `tools` / `call` 三个开发命令 |

**三条机制直接就是我们架构里要的**：

1. **写确认**：未标 `readOnly` 的工具执行前调服务端，员工网页同意、**同参数再调一次**才执行；连不上就**不执行**
2. **审计回报**：只报扩展、版本、工具、耗时、成败——**不带参数和返回内容**
3. **跨 harness 信任分级**：`DSH_EE_HARNESS=dsh|claude-code|codex`。DSH 自己有审批卡，默认不再要服务端确认——**这就是我们架构 §1.1 的令牌类型决定信任等级**

### 3.3 跨 harness 适配 ← `dsh-ee/extensions/official/`

| 目标 | 源文件 | 说明 |
|---|---|---|
| `packages/plugin/adapters/claude-code/setup.mjs` | `claude-code/setup.mjs` | 4.8 KB，一条命令写好 `.mcp.json` 和技能 |

### 3.4 薄服务端 ← `dsh-ee/server/internal/`

**只抄令牌与信任这一条线**，其余全部不抄。

| 目标 | 源文件 | 大小 |
|---|---|---|
| `packages/server/internal/secret/secret.go` | `secret/secret.go` | 1.8 KB — AES-256-GCM 存凭据 |
| `packages/server/internal/rbac/rbac.go` | `rbac/rbac.go` | 12.2 KB — 权限点目录、角色求并、**scope 与权限求交** |
| `packages/server/internal/rbac/scopes.go` | `rbac/scopes.go` | 2.4 KB |
| `packages/server/internal/eejwt/eejwt.go` | `eejwt/eejwt.go` | 5.7 KB — 5 分钟短 JWT |
| `packages/server/internal/lease/lease.go` | `lease/lease.go` | 7.9 KB — 后台任务租约（TTL/3 续约、停机释放） |
| `packages/server/internal/api/tokens.go` | `api/tokens.go` | 19.2 KB — 签发、吊销、额度、模型限制 |
| `packages/server/internal/api/introspect.go` | `api/introspect.go` | 9.6 KB — 自省只返元数据、`active:false` 带可解释 reason |
| `packages/server/internal/api/refresh.go` | `api/refresh.go` | 8.4 KB — 一次性轮换、复用检测吊销整族 |
| `packages/server/internal/api/principal.go` | `api/principal.go` | 7.0 KB |
| `packages/server/internal/api/clients.go` | `api/clients.go` | 11.3 KB — API client 注册、`client_credentials` |
| `packages/server/internal/store/tokens.go` | `store/tokens.go` | 17.5 KB |
| `packages/server/internal/store/tokens_refresh.go` | `store/tokens_refresh.go` | 14.9 KB |
| `packages/server/internal/store/clients.go` | `store/clients.go` | 4.8 KB |
| `packages/server/internal/store/rbac.go` | `store/rbac.go` | 19.2 KB |
| `packages/server/internal/store/leases.go` | `store/leases.go` | 5.0 KB |
| 迁移 | `0003_rbac.sql` `0008_tokens.sql` `0032_token_client_kind.sql` `0035_token_refresh_tokens.sql` `0035_background_leases.sql` `0036_api_clients.sql` | ~10 KB |

**小计约 150 KB Go + 10 KB SQL。** 加上对应测试约 100 KB。

### 3.5 不抄

| 不抄 | 原因 |
|---|---|
| `api/gateway.go` `llm.go` | 模型网关是别人的地盘 |
| `internal/mcp` `internal/openapi` | MCP 网关是别人的地盘；我们复用 MCP |
| `internal/kb` `internal/datahub` | 知识库、数据中台是别人的地盘 |
| `internal/registry` | npm 源 |
| `dsh-plugin/src/{apps,workbench,center,brand}*` | 能力中枢与工作台 UI |
| `internal/{dingtalk,feishu}` | 他们的 bot 集成；我们的沟通层要重做（见 §4.4） |

---

## 4. dsh-ee 没有、必须自己写的

这是抄不到的部分——**也是我们的护城河所在**。

### 4.1 Agent 身份与委托

dsh-ee 没有「Agent 实例」这个概念，它只有员工 + 令牌 + 能力。我们要加：

- `agent_blueprint`（蓝图：岗位、能力、等级、默认授权）
- `agent_instance`（实例：Agent ID、委托人、部门、赞助人、生效期、状态）
- 审计双身份：每条事件同时带员工 ID 与 Agent 实例 ID
- 赞助人转移与默认不活跃策略

**估算**：服务端 3 张表 + 一组 API，客户端一个状态视图。

### 4.2 记忆

dsh-ee 完全没有记忆。我们要做：

- `storageDomain` 存结构化条目（owner / agent / scope / type / classification / source_ref / valid_from / valid_to / created_by / approved_by）
- `node:sqlite` + FTS5 存检索索引，**写入时 bigram 预分词**
- 先 `WHERE` 过滤权限与密级，再 `MATCH`
- 个人 / 团队分层，团队记忆审核后生效

**已验证的硬约束**：`unicode61` 把整句中文当一个 token（词级查询 0 命中）；`trigram` 对两字词 0 命中。**不做分词层，中文检索等于不存在。**

### 4.3 「需要你」队列

dsh-ee 的确认是**同步阻塞**的（等网页同意）。我们要做**排队不打断**：

- 高风险但不紧迫 → 挂起该分支，进队列，主线继续
- 跨 harness 统一队列，状态：`needs you` / `working` / `done` / `failed`
- 30 分钟超时按拒绝处理
- **打断次数计数并可见**——注意力预算的验收线

**技术前提**：派子 Agent 执行需审批的动作，主 Agent 不阻塞。**这是探针 7，做不到就要改设计。**

### 4.4 沟通层

dsh-ee 的 `bot-chat.ts` 是「把 dsh-ee 的通知推到飞书/钉钉」，方向和我们不同——我们要的是 **Agent 以自己的名义在团队里说话**。

要做的：

- 署名机制（合规硬要求）
- 动作分级表（私聊回复允许 / 主动发群需确认 / 建群拉人拒绝或需确认 / **冒充本人永远拒绝**）
- 幂等键、不可逆动作标注、批量阈值

---

## 5. 实施顺序

```mermaid
flowchart LR
  M0["M0 探针"] --> M1["M1 单机可用"]
  M1 --> M2["M2 自主与协作"]
  M2 --> M3["M3 企业骨架"]
  M3 --> M4["M4 企业可用"]
```

### M0 · 探针（先跑，不写产品代码）

| # | 探针 | 为什么先跑 |
|---|---|---|
| 6 | **依赖声明陷阱** | 在 `inject` 里写 `required: false` 的新服务会不会让插件卡死。**写第一行代码前就要定规矩** |
| 7 | **审批能否不阻塞主线** | 派子 Agent 挂起、主 Agent 继续。做不到要改设计 |
| 4 | **会话日志与记忆对账** | 平台不许插件追加新事件类型，记忆必须走独立存储 |
| 2 | 审批服务真实粒度 | 策略只有 `ask`/`never`，能否表达"这类要问、那类直接拒" |
| 3 | bigram 检索质量 | 真实语料能不能召回、索引膨胀多少 |
| 5 | 定时任务 + 任务板组合 | 投递到新会话时任务板可见性、最小间隔是否够防刷屏 |
| 1 | preset 能否承载完整 Agent | 装一个 preset 是否真的隔离出"另一个人的 Agent" |

### M1 · 单机可用

抄客户端四件（approval / token / device / http）+ 写记忆 + 人设。

**出口：你自己天天用。** 这是唯一能立刻验证、也最诚实的指标。

### M2–M4

见 `docs/ARCHITECTURE.md` §9。

---

## 6. 风险

| 风险 | 应对 |
|---|---|
| **抄来的代码带着 dsh-ee 的假设** | 我们不是能力中枢，抄来的模块要按我们的边界裁剪。逐文件加改动说明，别整包搬 |
| **`node:sqlite` 是实验特性** | 加一层薄封装锁死用法；平台自身已在用，升级风险可控 |
| **上游 dsh-ee 改动** | 我们是抄写不是依赖，不跟上游版本；但要注意它修的 bug 我们也要修 |
| **客户端只是弱保证** | dsh-ee 自己写明「本机进程可以不问、不报」。真正的闸门在服务端，由令牌类型决定 |
| **中文检索** | bigram 预分词是硬门槛，不做就等于没有检索 |
| **审批阻塞主线** | 探针 7 验证；做不到就退回"审批时挂起整个 Agent"并接受注意力代价 |

---

## 7. 归属与合规

- `LICENSE`：Apache-2.0 官方原文
- `NOTICE`：列出所有改编自 dsh-ee 的部分
- **每个抄来的文件加头部注释**：来源仓库、源路径、改动说明
- 不抄 dsh-ee 的 `docs/plugin-dev/standards/`（CC BY 4.0，另行授权）
- 不抄其 Inter 字体（OFL）

---

## 参考来源

| 内容 | 来源 |
|---|---|
| 全部可抄代码 | [dsh-ee](https://github.com/hikariming/dsh-ee)（Apache-2.0） |
| 端侧 SDK 机制 | [extensions/sdk-local](https://github.com/hikariming/dsh-ee/tree/main/extensions/sdk-local) |
| 令牌生命周期 | [docs/token-lifecycle.md](https://github.com/hikariming/dsh-ee/blob/main/docs/token-lifecycle.md) |
| 平台自身用 SQLite FTS5 | `@deepseek-ai/dsh-session-query-sqlite`（零原生依赖） |
| 平台契约 | DSH 运行时 `cordis_inspect` 实查 |
