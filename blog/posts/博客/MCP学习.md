---
title: MCP学习
date: 2026-12-18
category: 学习笔记
tag:
  - MCP
  - FastMCP
---

# MCP学习

## 层级

- 第一层：MCP 基础层
- 第二层：MCP 工具设计
- 第三层：生产化能力（可靠性、可观测性、安全、MCP Gateway）

今天主要把 MCP 的工具设计和生产化能力。

## 0. MCP Server 的结构，以及在这个结构里开发一个 MCP Tool 的流程

MCP Server 使用 FastMCP（需要去看）。

![gtt-mcp-server 工具分层与调用链路](./images/mcp-server-layers.png)

图中的结构：

- **MCP Client / Host**：Codex、Claude、Mastra Agent、测试用 `src/client`。
- **Shared Schema**：`src/shared/modules/...`，Zod 输入/输出契约，包含类型、默认值、范围约束。
- **启动时装配**：`server/index.ts` → `modules/*/index.ts` → `registerTools(server, api)` → `createOpsMcpServer()`。不会自动扫描目录，必须显式装配。
- **MCP Server（`gtt-mcp-server` · `src/server`）**：
  1. **Runtime Wrapper**（`src/server/index.ts`）：包装 `server.tool`，统一日志、权限预检、E2EE 解码；校验输入后调用 handler。
  2. **Tool Registration（含 handler）**（`src/server/modules/.../tools.ts`）：包含 name、title、description、input、output、annotations；handler 形式为 `async (input) => { resolve context; return api.xxx(...) }`。
  3. **Upstream API Adapter**（`src/server/modules/.../api.ts`）：固定 URL、DTO 映射、身份注入、超时控制、响应校验、凭证脱敏；通过 HTTP POST 调用 Java 业务服务。
- **Java 业务服务**：BrandSetup、BrandLayout、VideoMart、VideoShow。

实线表示运行时请求路径：

```text
MCP Client / Host
  -> Runtime Wrapper（校验输入、调用 handler）
  -> Tool Registration（handler 调用 api.xxx()）
  -> Upstream API Adapter（HTTP POST）
  -> Java 业务服务
```

虚线表示启动装配与 Schema 复用：Shared Schema 为 Tool Registration 提供 input/output；启动时装配把工具注册到 Server，不会自动扫描目录，必须显式装配。

对应到开发一个 MCP Tool 的流程：Shared Schema 定义输入输出 → Tool Registration 声明工具并写 handler → Upstream API Adapter 做字段映射并调用后端 API → 启动时显式装配注册。

## 1. MCP 里的工具是怎么写的

下面举两个例子：创建直播 Channel、查询所有 Channel。

### 1.1 创建直播 Channel

写一个 tool，整体分为两层：一层是 tool 本身怎么写，另一层是 tool 之外的切面层怎么写。

#### Tool 之外的切面层

这个 `mcp-server` 优先提供给本地访问，采用的鉴权方式是 OAuth 2.0 授权码模式：用户在弹出的浏览器端登录账号后，拿到授权码，用授权码换取登录认证的 authorization（token），之后每次调用 MCP 都带这个 token。

#### Tool 本身

MCP Server 开发一个 tool 分为三层：

1. **Schema 层**：定义接口的输入和输出。
2. **工具注册层**：写工具的 name / description / 输入 / 输出，以及 handler 执行逻辑（真正执行这个工具的业务逻辑）。
3. **API 适配层**：与真实的后端 API 进行字段映射并发起调用。

#### description 怎么写

description 是面向大模型的，提供给大模型依据描述来选择对应的工具，所以它实际表达的是一种选择信号和决策依据。编写 description 不能按照原先 Java OpenAPI 文档中面向开发者的接口描述来写：在 OpenAPI 文档中可能只是一句“创建直播频道”，其他信息从文档的其他部分获取，例如哪些参数是必带的；但是对于 tool，这里是这么写的：

- **做什么**：在已验证的 Company 和 Brand 下创建一个 Channel，支持 LIVE、YouTube、LINEAR 和 MOSAIC 四种类型。
- **什么时候用**：当用户明确要求新建 Channel，并提供 channelNumber 以及对应 channelType 所需配置时使用。什么时候应该用相邻工具：编辑已有 Channel 时使用 update_bizoperation_brandsetup_channel；查询 Channel 时使用 list_bizoperation_brandsetup_channels 或 get_bizoperation_brandsetup_channel；检查 EPG/Source 是否可绑定使用 check_bizoperation_brandsetup_channel_dependencies。
- **前置条件**：必须提供 channelNumber、drmTypeId 和包含 en-US 条目的 channelI18nList；根据 channelType 提供对应必填字段；每个传入的 EPG 必须为 Online，每个 Source 必须为 Online；显式传入的 brandId 必须属于当前认证 Company。
- **副作用**：会创建一个 Channel，并可能创建关联的 composed source；属于非幂等写操作，请求不会自动重试；如果前置检查失败，不会提交 Channel 写入。
- **返回什么**：返回上游写入 acknowledgement，包含 status、domain、operation、httpStatus 和上游 data；成功时不返回新 Channel ID，需要通过 list_bizoperation_brandsetup_channels 回读确认。

#### 前置依赖与 Skill over MCP Tool

这个 tool 的前置依赖：

- 外部依赖必须已经准备好：如果传了 `epgId`，对应 EPG 必须是 `Online(1)`；
- 如果 `sourceList` 里引用了 Source，每个 Source 的 `visibleStatus` 都必须是 `Online(1)`。

是否需要采用 Skill over MCP Tool：不需要。

### 1.2 查询所有 Channel

工具名：`list_bizoperation_brandsetup_channels`。

用于查询 Channel；创建 Channel 成功时不会返回新 Channel ID，需要通过这个工具回读确认。

（查询工具的 Schema、description 等具体内容待补充。）

## 2. MCP 工具写到应用的链路

按图中的调用关系：

1. **MCP Client / Host**：Codex、Claude、Mastra Agent、测试用 `src/client`。
2. **Runtime Wrapper**（`src/server/index.ts`）：包装 `server.tool`，统一日志、权限预检、E2EE 解码；校验输入并调用 handler。
3. **Tool Registration（含 handler）**（`src/server/modules/.../tools.ts`）：注册工具的 name、title、description、input、output、annotations，handler 形如 `async (input) => { resolve context; return api.xxx(...) }`，调用 `api.xxx()`。
4. **Upstream API Adapter**（`src/server/modules/.../api.ts`）：固定 URL、DTO 映射、身份注入、超时控制、响应校验、凭证脱敏，通过 HTTP POST 调用上游。
5. **Java 业务服务**：BrandSetup、BrandLayout、VideoMart、VideoShow。

启动时装配链路：`server/index.ts` → `modules/*/index.ts` → `registerTools(server, api)` → `createOpsMcpServer()`，不会自动扫描目录，必须显式装配；Shared Schema 提供 input/output 契约给 Tool Registration。

## 3. 简历里 MCP 这行怎么写

MCP Gateway + MCP Apps + MCP

（具体表述待补充。）

## 4. 为什么使用 FastMCP，而不直接使用官方推荐的 MCP SDK

（待补充。FastMCP 还需要去看。）
