---
title: MCP学习
date: 2026-12-18
category: 学习笔记
tag:
  - MCP
  - FastMCP
  - AI Agent
  - 架构
---

# MCP学习

今天把 MCP 这块从头梳理了一遍，重点落在两个地方：**MCP 工具怎么设计**，以及**它怎么从“本地能跑”走到“生产可用”**。下面按“能力地图 → Server 结构 → 工具写法 → 两个例子 → 调用链路 → 生产化 → 技术选型 → 简历表达”的顺序记一遍。

## 0. 先画地图：MCP 的三层能力

我把 MCP 分成三层来看：

| 层级 | 回答的问题 | 关键词 |
| --- | --- | --- |
| 第一层：MCP 基础层 | MCP 是什么，消息怎么流动 | Host / Client / Server、tools / resources / prompts、`initialize`、`tools/list`、`tools/call`、stdio / Streamable HTTP |
| 第二层：MCP 工具设计层 | 模型能不能选对工具、传对参数、做完能确认结果 | Schema 契约、name / description、handler、API 适配层、前置条件、副作用、返回语义 |
| 第三层：生产化能力 | 能不能稳定、安全、可观测地上线 | 可靠性、可观测性、安全、MCP Gateway、MCP Apps |

第一层是协议基础。Host 是用户实际使用的 AI 应用，比如 Codex、Claude、Mastra Agent；Host 内部为每个 MCP Server 建立一个 Client 连接。Server 把外部系统的能力暴露成 tools、resources 或 prompts。一次典型的工具调用会经过：Client 初始化连接并协商能力，Server 通过 `tools/list` 告诉 Client 有哪些工具以及它们的 description 和输入 Schema，模型决定调用哪个工具，Host 通过 `tools/call` 发起调用，Server 执行后把结构化结果返回给模型。底层消息走 JSON-RPC，具体承载可以是 stdio，也可以是 Streamable HTTP 这类传输方式。

第二层和第三层是今天真正要展开的部分。工具能跑通不等于能被模型正确使用，更不等于能放心地写生产数据。

## 1. gtt-mcp-server 的结构：分层与调用链

先看整体结构。图中实线是运行时请求路径，虚线是启动装配与 Schema 复用：

![gtt-mcp-server 工具分层与调用链路](./images/mcp-server-layers.png)

### 1.1 六块结构，各自负责什么

| 模块 | 位置 | 职责 |
| --- | --- | --- |
| MCP Client / Host | Codex、Claude、Mastra Agent、测试用 `src/client` | 承载模型，发现工具，发起 `tools/call`，消费结果 |
| Shared Schema | `src/shared/modules/...` | 用 Zod 定义输入 / 输出契约，包括类型、默认值、范围约束，供注册层复用 |
| Runtime Wrapper | `src/server/index.ts` | 包装 `server.tool`，统一处理日志、权限预检、E2EE 解码等切面逻辑 |
| Tool Registration（含 handler） | `src/server/modules/.../tools.ts` | 写工具的 name、title、description、input、output、annotations，以及真正的 handler 执行入口 |
| Upstream API Adapter | `src/server/modules/.../api.ts` | 与真实后端 API 做字段映射并发起调用：固定 URL、DTO 映射、身份注入、超时控制、响应校验、凭证脱敏 |
| Java 业务服务 | BrandSetup、BrandLayout、VideoMart、VideoShow | 真正承载业务规则与数据写入的上游系统 |

这里比较关键的是**职责分离**：

- Runtime Wrapper 统一收口横切逻辑，每个工具不用各自再写一套日志和权限检查。
- Tool Registration 只关心“这个工具叫什么、什么时候用、入参出参是什么、handler 怎么编排”。
- Upstream API Adapter 把 MCP 协议世界翻译成 Java 后端的 DTO 世界，上游接口变化尽量只影响适配层。
- Shared Schema 是契约的唯一来源，避免“模型看到的 Schema”和“服务端实际校验的规则”对不上。

### 1.2 在这个结构里新增一个 MCP tool 的流程

1. **先定工具边界。** 想清楚它是一个读工具还是写工具、对应哪一个原子业务能力、应该叫什么名字，以及它和相邻工具的边界。例如创建用 `create_bizoperation_brandsetup_channel`，修改用 `update_bizoperation_brandsetup_channel`，查询用 `list_bizoperation_brandsetup_channels` 或 `get_bizoperation_brandsetup_channel`。
2. **写 Shared Schema。** 在 `src/shared/modules/...` 里用 Zod 定义输入和输出，包括必填 / 可选字段、枚举、默认值、数值范围和跨字段条件约束。这份 Schema 既用于给模型生成输入定义，也用于运行时校验。
3. **写 Tool Registration。** 在 `src/server/modules/.../tools.ts` 里声明 name、title、description、input、output、annotations，然后实现 handler。handler 保持薄，只做上下文解析和调用编排，不在里面堆协议细节和 HTTP 拼装。
4. **写 Upstream API Adapter。** 在 `src/server/modules/.../api.ts` 里把工具入参映射成后端 DTO，向固定的上游地址发起请求，注入服务端解析出的身份，设置超时，校验响应，并把凭证和内部字段脱敏掉。
5. **显式装配模块。** 每个模块通过 `modules/*/index.ts` 暴露 `registerTools(server, api)`，根入口 `server/index.ts` 的 `createOpsMcpServer()` 显式调用各模块注册。**不会自动扫描目录**，哪些工具暴露出去由启动装配决定。
6. **让切面自动生效。** 因为工具通过 Runtime Wrapper 包装过的 `server.tool` 注册，新工具自动获得统一日志、权限预检和 E2EE 解码，不需要每个工具重复实现。
7. **用测试客户端验证。** 用 `src/client` 或 MCP Inspector 一类工具做本地验收，至少覆盖成功调用、Schema 校验失败、未认证 / 无权限、前置条件失败、上游超时或报错、写后回读这几类路径。

这里的设计取向是**显式装配**。自动扫描目录写起来少几行，但会让“到底哪些文件变成了线上可调用工具”变得不透明，测试文件或实验模块也可能被误加载。显式注册多了一步，但工具暴露面可审计，启动失败也更早暴露。

## 2. MCP 工具是怎么写的

讲一个具体工具，比如创建直播频道的工具，我会把它分成两部分：**Tool 之外的面层（切面层）**，以及 **Tool 本身的三层**。

### 2.1 Tool 之外：OAuth2 授权码模式与统一切面

这个 MCP Server 优先提供本地访问，但本地访问不等于不用鉴权。因为工具操作的是真实 Company 的数据，甚至包含写入，所以认证和授权必须在服务端入口收口。我们这里采用的是 **OAuth 2.0 授权码模式（Authorization Code）**：

```text
用户在浏览器端登录并同意授权
  -> 授权服务回调用户拿到的 authorization code
  -> 客户端用授权码向授权服务换取 access token
  -> 之后每次调用 MCP 都携带 Authorization: Bearer <token>
  -> MCP Server 校验 token，解析当前用户与 Company / Brand 上下文
  -> Runtime Wrapper 做权限预检，再进入具体工具
```

这条链路有几个原则：

- **token 不进入工具参数。** 授权凭证放在传输层的认证头里，不能指望模型在入参里传 token；同理，tenant、role、userId 这类身份字段也不应该由模型自由填写。
- **身份从 token 推导出来。** Server 从经过校验的 token 里解析当前用户、Company 和 Brand，形成可信上下文。入参里即使出现 `brandId`，也只能是“选择哪一个对象”，并且必须校验它属于当前已认证的 Company。
- **切面统一处理。** 鉴权、权限预检、统一日志、E2EE 解码放在 Runtime Wrapper，业务工具只拿到解析好的上下文。
- **本地优先只是缩小暴露面**，不是取消安全边界的理由。

如果面试里继续追问，公共客户端场景下的授权码模式通常还要配合 PKCE，access token 要短时效、可刷新、可撤销，服务端每次都要重新校验 scope 和对象归属，不能因为“刚才验过”就放行。

### 2.2 Tool 本身：Schema、注册、适配三层

| 层 | 主要位置 | 负责什么 |
| --- | --- | --- |
| Schema 层 | Shared Schema（`src/shared/modules/...`） | 定义接口输入输出的类型与约束：字段类型、必填 / 可选、默认值、范围、条件必填 |
| Tool 注册层 | `src/server/modules/.../tools.ts` | 定义 name、title、description、input、output、annotations，以及 handler 执行逻辑 |
| API 适配层 | `src/server/modules/.../api.ts` | 把工具输入映射为上游字段，注入身份，调用真实后端 API，处理超时与响应 |

#### Schema 层：把契约写在代码里

Schema 层是“工具能接收什么、会返回什么”的正式契约。输入 Schema 不仅给模型看，还在服务端做运行时校验；输出 Schema 则用来约束返回结构，避免上游字段漂移后把脏数据直接丢给模型。像枚举、数值范围、条件必填这些规则，最好在这里就表达出来，而不是只写在描述文字里。

#### Tool 注册层：工具的身份、选择信号与 handler

注册层是工具对外的门面。以创建 Channel 为例，注册形态大致是这样（结构示意，具体签名以项目的 Runtime Wrapper 为准）：

```ts
server.tool({
  name: "create_bizoperation_brandsetup_channel",
  title: "创建 Channel",
  description: CREATE_CHANNEL_DESCRIPTION,
  inputSchema: CreateChannelInputSchema,
  outputSchema: CreateChannelOutputSchema,
  annotations: { readOnlyHint: false, idempotentHint: false },
  handler: async (input, ctx) => {
    const identity = await resolveIdentity(ctx);
    return channelApi.create(input, identity);
  },
});
```

其中 handler 的写法体现了一个重要原则：**handler 只做编排，不做协议杂活**。Resolver 拿到可信上下文后，调用 `api.xxx(...)`；日志、鉴权、解密等已经由外层切面处理完。

annotations 是给 Host 的辅助提示，比如查询工具可以标 `readOnlyHint: true`、`idempotentHint: true`，让 Host 更放心地并行或重试；创建工具则应标明它不是只读、也不是幂等。要注意 annotations 只是 hint，不能代替服务端自己的权限与安全检查。

#### API 适配层：协议世界到后端世界的翻译

适配层是防腐层。它负责：

- **固定上游 URL**：地址由服务端配置决定，不能让模型自由传 `baseUrl` 或任意 URL，否则会引入 SSRF 一类风险。
- **DTO 映射**：把工具的入参映射成 Java 后端的字段结构，把上游响应映射回输出 Schema。
- **身份注入**：把认证上下文中的 Company / Brand / 用户身份注入请求，不信任模型自报身份。
- **超时控制**：避免上游卡住时把一次 MCP 调用无限悬挂。
- **响应校验**：检查上游返回是否符合预期结构，把上游错误与协议错误区分开。
- **凭证脱敏**：不把上游凭证、内部字段、敏感数据透出给模型。

### 2.3 description：写给模型看的接口说明

这是今天我觉得最有意思的一块。Tool 的 description **不是给开发者看的 OpenAPI 摘要**，它是面向大模型的**选择信号和决策依据**。

在传统 OpenAPI 文档里，接口描述可能只写一句“创建直播频道”，因为开发者会继续看参数表、响应说明等其他部分。但模型在工具列表里看到的是大量工具，它需要在上下文中判断：现在该不该调这个工具？该调哪一个相邻工具？需要先向用户收集什么？调完会发生什么？

以创建 Channel 为例，我们的 description 写成了这样：

> **做什么**：在已验证的 Company 和 Brand 下创建一个 Channel，支持 LIVE、YouTube、LINEAR 和 MOSAIC 四种类型。
>
> **什么时候用**：当用户明确要求新建 Channel，并提供 channelNumber 以及对应 channelType 所需配置时使用。编辑已有 Channel 时使用 update_bizoperation_brandsetup_channel；查询 Channel 时使用 list_bizoperation_brandsetup_channels 或 get_bizoperation_brandsetup_channel；检查 EPG / Source 是否可绑定使用 check_bizoperation_brandsetup_channel_dependencies。
>
> **前置条件**：必须提供 channelNumber、drmTypeId 和包含 en-US 条目的 channelI18nList；根据 channelType 提供对应必填字段；每个传入的 EPG 必须为 Online，每个 Source 必须为 Online；显式传入的 brandId 必须属于当前认证 Company。
>
> **副作用**：会创建一个 Channel，并可能创建关联的 composed source；属于非幂等写操作，请求不会自动重试；如果前置检查失败，不会提交 Channel 写入。
>
> **返回什么**：返回上游写入 acknowledgement，包含 status、domain、operation、httpStatus 和上游 data；成功时不返回新 Channel ID，需要通过 list_bizoperation_brandsetup_channels 回读确认。

拆开看，每一条都在给模型提供决策信息：

- **做什么**：划能力边界，让模型知道这个工具能覆盖哪些 Channel 类型。
- **什么时候用**：给出正向触发条件，同时点名相邻工具，减少“该更新却调了创建”“只是想查询却发起写入”的误选。
- **前置条件**：告诉模型需要收集哪些必填信息，以及哪些外部对象必须处于可用状态；缺信息时应先问用户，而不是盲目调用。
- **副作用**：这是风险信号。非幂等写操作、可能创建关联资源、不会自动重试、检查失败不会落库，这些信息直接影响 Host 是否要弹确认、是否要自动重试。
- **返回什么**：告诉模型成功响应里没有新 Channel ID，因此下一步应该回读确认，而不是把 ack 当成最终业务确认。

所以 description 不是越短越好，也不是营销文案，而是**准确、可执行、可验证的工具使用指南**。它既影响模型选不选得对工具，也影响选对之后能不能把下一步做对。

### 2.4 前置依赖，以及要不要 Skill over MCP Tool

创建 Channel 的外部前置依赖主要有三类：

| 依赖 | 要求 |
| --- | --- |
| 传入了 `epgId` | 对应的 EPG 必须是 `Online`（状态值 `1`） |
| `sourceList` 里引用了 Source | 每个 Source 的 `visibleStatus` 必须是 `Online`（`1`） |
| 显式传入了 `brandId` | 该 Brand 必须属于当前已认证的 Company |

这些不是“写在文档里让调用方自觉遵守”的软约束，而是真正会影响写入结果的硬前置条件：前置检查失败，不会提交 Channel 写入。

至于**是否需要 Skill over MCP Tool**，这里的答案是不需要。Skill over MCP Tool 可以理解为在工具之上再套一层技能说明，用提示词指导模型如何编排或约束工具调用。这个场景不需要，原因有三点：

1. 创建 Channel 本身是一个边界清晰的单一操作，description 已经把“做什么、何时用、相邻工具、前置条件、副作用、返回值”说清楚了。
2. 真正的硬约束由 Schema、服务端预检和 Wrapper 权限检查兜底，不依赖模型是否记得读一段额外指令。
3. 再加一层 Skill，会让使用规则出现两个来源：tool description 和 Skill 文案。两边一旦不一致，模型更容易困惑，维护成本也更高。

那什么时候才值得加 Skill？通常是多个工具必须按特定业务流程组合，或者需要补充工具 Schema 表达不了的领域策略、结果呈现规范时。Skill 负责流程编排与使用指导，安全边界仍然要落在服务端。

## 3. 两个例子：一个写工具，一个读工具

### 3.1 写工具：创建直播频道 `create_bizoperation_brandsetup_channel`

按三层拆开看：

| 层 | 创建 Channel 的内容 |
| --- | --- |
| Schema 层 | 输入包含 `channelNumber`、`drmTypeId`、`channelI18nList`（至少包含 en-US 条目）、`channelType`（LIVE、YouTube、LINEAR、MOSAIC 四选一）以及各类型对应必填项；还包括可选的 EPG、Source、Brand 选择信息。输出是上游写入 acknowledgement。 |
| 注册层 | 工具名 `create_bizoperation_brandsetup_channel`，description 使用上面的五段式说明，annotations 标记非只读、非幂等，handler 解析身份后调用创建 API。 |
| 适配层 | 将输入映射为创建 Channel 的后端 DTO，注入当前身份，向固定上游地址发起 HTTP POST，做超时控制、响应校验与凭证脱敏。 |

handler 的实际编排很薄：

```ts
handler: async (input, ctx) => {
  const identity = await resolveIdentity(ctx);
  return channelApi.create(input, identity);
}
```

一次创建调用完整跑下来是：

1. Runtime Wrapper 先完成 token 校验、权限预检、日志与 E2EE 解码。
2. Schema 校验入参，包括 `en-US` 多语言条目和按 `channelType` 区分的必填字段。
3. 执行前置依赖检查：EPG 必须 Online，Source 必须 Online，显式 `brandId` 必须属于当前 Company；任意一项失败就不提交写入。
4. Adapter 把入参映射为上游 DTO，注入身份并调用 Java 业务服务。
5. 上游返回写入 acknowledgement，包含 `status`、`domain`、`operation`、`httpStatus` 和上游 `data`。
6. 因为成功时不会返回新 Channel ID，需要再用 `list_bizoperation_brandsetup_channels` 回读确认。

这里有两个可靠性要点：**它是非幂等写操作，所以请求不会自动重试**；如果请求已经发出但客户端超时，状态可能是“不确定”，应该先查询实际结果，再决定是否重试，而不是直接再创建一次。

### 3.2 读工具：查询所有 Channel `list_bizoperation_brandsetup_channels`

查询工具正好和写工具形成对照。它返回当前已认证 Company（以及对应 Brand 范围）下可见的 Channel 列表，不是绕过权限的“全库查询”。

Schema 层只暴露查询需要的筛选、分页等输入，以及 Channel 摘要的输出结构；Company、Brand、用户身份来自认证上下文，不出现在模型可填写的参数里。

description 可以这样写：

> **做什么**：查询当前已认证范围下的 Channel 列表。
>
> **什么时候用**：用户想查看、检索已有 Channel，或者创建 / 修改后需要回读确认时使用。已知具体标识只查一个时使用 `get_bizoperation_brandsetup_channel`；新建使用 `create_bizoperation_brandsetup_channel`；修改使用 `update_bizoperation_brandsetup_channel`。
>
> **副作用**：只读，不修改任何数据。
>
> **返回什么**：当前认证范围内可见的 Channel 列表，可用于页面展示，也用于写后回读确认。

注册时它适合标注 `readOnlyHint: true`、`idempotentHint: true`。handler 和适配器同样保持简单：

```ts
// 结构示意
handler: async (input, ctx) => {
  const identity = await resolveIdentity(ctx);
  return channelApi.list(input, identity);
}
```

适配层会把查询条件映射成上游参数，注入身份与范围限制，调用固定 URL，最后按输出 Schema 校验结果、去掉内部字段和凭证再返回。

读和写放在一起对比，设计差异就很清楚：

| 对比项 | 创建 Channel | 查询所有 Channel |
| --- | --- | --- |
| 操作类型 | 写 | 读 |
| 副作用 | 创建 Channel，可能创建关联的 composed source | 无 |
| 幂等性 | 非幂等，不能自动重试 | 只读幂等 |
| 成功返回 | 上游写入 acknowledgement，不含新 Channel ID | 认证范围内可见的 Channel 列表 |
| 主要风险 | 重复创建、前置条件不满足、超时后状态不确定 | 越权读取、返回字段泄露、返回体过大 |
| 结果确认 | 写后用 `list_bizoperation_brandsetup_channels` 回读 | 直接展示查询结果 |

## 4. 从写工具到应用：装配链路与运行链路

工具的“写法”解决的是单个能力怎么定义，真正进入应用还要看两条链路：启动时怎么装配，运行时怎么调用。

### 4.1 启动装配：代码怎么变成模型能看到的工具

```text
server/index.ts
  -> modules/*/index.ts
  -> registerTools(server, api)
  -> createOpsMcpServer()
```

模块入口把该领域的工具组注册到 Server 上，根入口显式装配所有需要对外暴露的模块。服务启动后，MCP Client 通过 `tools/list` 就能拿到每个工具的 name、title、description、输入输出 Schema 与 annotations。这里“不会自动扫描目录”的意义就在于：**新增文件不等于自动暴露工具，必须显式接入装配**。

### 4.2 运行链路：从模型的一次决定到 Java 的一次写入

以“帮我在当前 Brand 下创建一个 Channel”为例：

```text
MCP Host（Codex / Claude / Mastra Agent）
  -> MCP Client：发起 tools/call，并携带认证 token
  -> Runtime Wrapper：鉴权、权限预检、统一日志、E2EE 解码、入参校验
  -> Tool Registration：handler 解析可信上下文
  -> Upstream API Adapter：DTO 映射、身份注入、超时控制、响应校验、凭证脱敏
  -> HTTP POST
  -> Java 业务服务（BrandSetup / BrandLayout / VideoMart / VideoShow）
  -> 结构化结果沿原路返回给模型
```

应用侧的感受是：用户在对话里提出需求，Host 把工具目录提供给模型，模型按 description 判断该调用 `create_bizoperation_brandsetup_channel`，并把参数组织成 `tools/call`；真正的权限、前置检查、字段映射和后端调用都发生在 MCP Server 内部。模型只负责选择与编排，业务正确性和安全边界由服务端保证。

## 5. 生产化能力：从“本地能调通”到“敢上线”

工具写出来只是第二步。真正上生产，还要补第三层：

### 5.1 可靠性

- **写前检查**：Schema 校验、前置依赖检查和权限预检必须发生在真正提交写入之前。
- **写后确认**：上游 ack 不等于业务闭环。创建 Channel 成功时不返回新 ID，就需要借助 `list_bizoperation_brandsetup_channels` 回读，确认数据真的存在且符合预期。
- **区分读写重试策略**：读工具通常幂等，重试相对安全；非幂等写工具不能自动重试。已经发出但超时的写请求属于状态不确定，必须先查询再决定下一步。
- **上游超时与响应校验**：设置明确超时，按输出 Schema 校验上游响应，避免上游结构变化被静默透传给模型。
- **错误语义清晰**：让模型和用户能区分参数校验失败、未认证、无权限、前置条件不满足、上游超时和上游业务失败，不同错误对应不同处理动作。

### 5.2 可观测性

Runtime Wrapper 统一打日志，至少让一次调用可以回答：谁在什么时候、以哪个 Company / Brand 身份、调用了哪个工具、耗时多少、结果成功还是失败、上游 HTTP 状态与业务码是什么。写操作还需要留下审计记录，方便回溯“模型为什么发起这次写入、当时用户是否确认、上游回了什么 acknowledgement”。

日志里要明确不记录：authorization code、access token、client secret、E2EE 明文和完整敏感载荷。身份信息按需脱敏，请求 ID 贯穿 MCP 调用与上游请求，出问题时能串起整条链路。

### 5.3 安全

- OAuth2 授权码流程负责“是谁”，服务端权限检查负责“能不能做”。
- 身份只从 token 推导，工具入参不接受 tenant、role、token；显式传入的 `brandId` 要做归属校验。
- 上游地址固定在 Adapter，工具参数里不出现可任意配置的 URL。
- E2EE 解码只发生在可信边界，返回给模型之前去掉凭证与内部字段。
- 写操作和破坏性操作需要 Host 侧的确认提示，annotations 提供辅助信号，最终边界仍在服务端执行。
- 工具返回内容对模型来说属于外部输入，不应被当作新的高优先级指令；涉及权限和写入策略时以服务端规则为准。

### 5.4 MCP Gateway

单个 MCP Server 能解决“一个业务域的工具怎么暴露”。当组织里出现多个 MCP Server、多个 Host、多种身份体系时，就需要 MCP Gateway 这样的统一入口：集中做路由与命名空间隔离、认证与 token 处理、工具白名单与访问策略、限流配额、审计日志和可观测性，以及协议版本兼容。

MCP Gateway 不是取代 MCP Server，而是把多个 Server 的访问治理收口。业务前置检查和字段适配仍然属于各自的 Server 和 Adapter。

### 5.5 MCP Apps

MCP Apps 解决的是交互呈现问题：工具可以返回可供 Host 渲染的 UI 资源，在对话里直接显示表格、表单、状态卡片或确认界面。比如查询 Channel 后用表格展示结果，创建 Channel 时展示带前置条件校验的表单与确认卡片，写入后再显示回读状态。

工具负责能力与数据，Apps 负责交互体验，服务端检查仍然照常生效。这是 MCP 从“模型能调用”走向“用户能顺畅使用”的下一层。

## 6. 为什么使用 FastMCP，不直接用官方 MCP SDK？

先澄清一个容易在面试里答偏的点：**FastMCP 和官方 SDK 不是二选一**。我们这里用的是 npm 上的 TypeScript `fastmcp`（punkpeye/fastmcp），它本身就是构建在官方 `@modelcontextprotocol/sdk` 之上的高层框架。不是“没用官方 SDK”，而是在官方 SDK 之上多包了一层提效抽象。

| 维度 | 官方 MCP SDK | FastMCP |
| --- | --- | --- |
| 定位 | 协议实现与底层基础件 | 官方 SDK 之上的高层开发框架 |
| 工具定义 | 自己接 `tools/list`、`tools/call` handler，处理 Schema 与响应细节 | 声明式注册，Zod Schema 自动生成 JSON Schema 并做运行时校验 |
| 返回值与错误 | 自己转换为合法的 MCP 内容与错误结构 | 自动转换返回值、内置错误处理习惯用法 |
| 上下文能力 | 需要自己打通会话、Request ID、日志、进度等 | 提供会话上下文、日志、进度、流式输出等便利能力 |
| 自由度 | 最高，可以精确控制协议行为 | 仍然很灵活，但受框架抽象影响，极限定制时要绕到底层 |
| 主要代价 | 样板代码多，容易在协议细节上踩坑 | 多一层第三方依赖，需要跟进版本与协议新特性 |

官方 SDK 提供的是协议底座：消息类型、初始化、能力协商、请求分发、传输层、会话管理。它给你最大控制权，但工具一多，每个工具都要重复处理参数解析、返回值转换、错误封装、上下文传递这些样板逻辑。

FastMCP 的价值是“把常用做法变成框架默认”：用 Zod 描述参数就得到校验和 Schema，注册一个工具就自动得到规范的 MCP 响应，日志、会话、进度、HTTP 传输、健康检查、内存传输测试等也有现成支持。我们团队本来就在 TypeScript + Zod 技术栈里，工具数量多，又要把主要精力放在 description、权限切面、前置依赖和后端适配这些更有业务含金量的地方，因此选 FastMCP 是合理的工程权衡。

它的代价也要正视：多一层依赖就多一份升级与兼容成本；遇到需要精细控制协议细节、特殊响应类型或自定义能力的场景，框架抽象可能不够用，需要绕回底层。工具很少、只需要一个最小 stdio Server 时，直接用官方 SDK 反而更轻。

面试口述可以这样说：

> 我们不是在 FastMCP 和官方 SDK 之间二选一。TypeScript 的 FastMCP 是构建在官方 SDK 之上的高层框架，官方 SDK 是协议底座。我们选 FastMCP，是因为团队使用 TypeScript + Zod，它能复用 Schema、减少协议样板代码，让我们把精力放在工具描述、OAuth2 切面、前置校验和上游适配这些真正重要的地方。我们也清楚它的代价：多一层依赖，遇到需要底层控制的场景要能回到官方 SDK。

另外要注意区分同名项目：Python 生态里也有一个著名的 FastMCP，它和 npm 上 punkpeye 的 TypeScript `fastmcp` 不是同一个代码库，只是设计理念相近。我们是 TS + Zod 技术栈，这里指的是后者。

## 7. 简历里 MCP 这行怎么写

简历里不建议只写“熟悉 MCP 协议 / 了解 FastMCP”，最好写成**做了什么 + 用了什么机制 + 解决了什么问题**。并且把 MCP Server、MCP Gateway、MCP Apps 分清楚：Server 是业务工具提供方，Gateway 是多 Server 的治理入口，Apps 是 Host 里的交互呈现层，三者不要揉成一个词。

可以把经历写成这样（“参与 / 负责 / 主导”按实际角色替换，没做过的部分不要写成已落地）：

> 参与品牌运营 MCP 能力建设：基于 FastMCP 将业务能力封装为 MCP 工具，按 Shared Schema、Tool Registration、Upstream API Adapter 三层解耦，接入 OAuth2 授权码鉴权、统一日志、权限预检与上游凭证脱敏；围绕非幂等写工具设计前置依赖校验、禁止自动重试与写后回读确认，并推进 MCP Gateway、MCP Apps 等生产化与交互能力建设。

如果需要拆成分点，可以按四块写：

- **工具开发**：基于 FastMCP 分层设计 Schema、注册与 API 适配层，落地 Channel 创建、查询等业务工具，并用面向模型的 description 写清能力边界、相邻工具、前置条件、副作用与返回语义。
- **安全与可靠性**：接入 OAuth2 授权码鉴权与权限预检，从可信上下文注入身份，对非幂等写操作做前置检查、禁止自动重试和写后回读确认。
- **可观测性**：在 Runtime Wrapper 统一收口日志与审计，串联工具调用与上游请求，并对 token、凭证与敏感载荷脱敏。
- **平台化**：MCP Gateway 做统一接入、鉴权、路由、工具治理与审计；MCP Apps 做对话内交互界面。还没有实际落地的部分，放到“技术规划 / 学习方向”，不要混进项目成果。

如果要用一句话版本：

> 围绕 MCP Server、MCP Gateway、MCP Apps 建设品牌运营工具链路：基于 FastMCP 分层落地业务工具与 OAuth2 鉴权，补齐写操作可靠性、安全审计和对话内交互能力。

数字也一样：工具数量、接入耗时、成功率、延迟这些指标只有在真实统计过之后才写，不要为了简历好看自己填。

## 8. 一页速记

- MCP 分三层：基础层解决协议与连接，工具设计层解决模型能不能选对、用对，生产化层解决可靠性、可观测性、安全、Gateway 与 Apps。
- `gtt-mcp-server` 的运行时链路是：Host / Client → Runtime Wrapper → Tool Registration（handler）→ Upstream API Adapter → Java 业务服务；启动时通过显式装配注册工具。
- Tool 本身分三层：Shared Schema、Tool Registration、Upstream API Adapter；Tool 之外由 OAuth2 授权码鉴权与 Runtime Wrapper 统一切面兜底。
- description 是写给模型的决策依据：做什么、什么时候用、相邻工具、前置条件、副作用、返回什么。
- 创建 Channel 是典型的非幂等写工具：EPG / Source 必须 Online，显式 `brandId` 必须属于当前 Company，前置检查失败不写入；上游 ack 不含新 ID，需要查询工具回读确认，且不能自动重试。
- 查询 Channel 是只读幂等工具：身份与数据范围来自认证上下文，返回给模型前要校验结构并脱敏。
- FastMCP 是官方 SDK 之上的提效框架，不是替代品；选择它是为了复用 Zod、减少协议样板、把精力花在真正重要的工具设计与生产化上。
