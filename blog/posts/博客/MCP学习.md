---
title: MCP学习
date: 2026-12-18
category: 学习笔记
tag:
  - MCP
  - FastMCP
---

### 1.你的mcp server的结构是什么样的，在这个结构里开发一个mcp tool的流程是什么？

* mcp server使用的fastMcp（需要去看），项目分为

![0942a1f31169a03ecada01e5658c8143.png](./images/mcp-server-layers.png)

### 2.你的mcp里的工具是怎么写的？举两个例子。

1. 我想说一下创建直播频道这个tool, 写一个tool 我会整体分为两层，一个是tool本身怎么写，一个是tool 之外的且面层怎么写
2. 我先从tool之外的切面层，我们这个mcp-server 优先提供给本地访问，采用的鉴权方式是oauth2.0授权码模式，用户在弹出的浏览器端登录账号后，拿到获取的授权码换取登录认证的authorzation, 之后每次调 MCP 都带这个 token。
3. tool本身看

   * 先说创建一个tool的流程是什么。我们的mcp server 开发一个tool分为三层，首先是定义接口输入输出的 Schema层，然后是工具注册层，这里会写工具的name/description/ 输入/输出，然后还有handler执行逻辑（真正执行这个工具的业务逻辑）,最后才是与真实的后端api进行字段隐射和发起调用的api 适配层
   * 然后说这个tool的description是什么，要举具体的例子。description 是面向大模型的，提供给大模型依据描述来选择对应的工具，所以它实际表达的是一种选择信号和决策依据，我们的编写就不能按照原先java openapi文档中面向开发者的接口描述一样，再openapi文档中可能就是一句话，创建直播频道，至于其他的信息，需要从文档的其他部分获取，例如那些参数是必带的，但是对于tool,我这里写了

       * 做什么：在已验证的 Company 和 Brand 下创建一个 Channel，支持 LIVE、YouTube、LINEAR 和 MOSAIC 四种类型。
       * 什么时候用：当用户明确要求新建 Channel，并提供 channelNumber 以及对应 channelType 所需配置时使用。什么时候应该用相邻工具：编辑已有 Channel 时使用 update_bizoperation_brandsetup_channel；查询 Channel 时使用 list_bizoperation_brandsetup_channels 或 get_bizoperation_brandsetup_channel；检查 EPG/Source 是否可绑定使用 check_bizoperation_brandsetup_channel_dependencies。
       * 前置条件：必须提供 channelNumber、drmTypeId 和包含 en-US 条目的 channelI18nList；根据 channelType 提供对应必填字段；每个传入的 EPG 必须为 Online，每个 Source 必须为 Online；显式传入的 brandId 必须属于当前认证 Company。
       * 副作用：会创建一个 Channel，并可能创建关联的 composed source；属于非幂等写操作，请求不会自动重试；如果前置检查失败，不会提交 Channel 写入。
       * 返回什么：返回上游写入 acknowledgement，包含 status、domain、operation、httpStatus 和上游 data；成功时不返回新 Channel ID，需要通过 list_bizoperation_brandsetup_channels 回读确认。

   * 再说这个tool的前置依赖是什么，是否需要采用skill over mcp tool(不需要)

       * 外部依赖必须已经准备好如果传了 epgId，对应 EPG 必须是 Online(1)；
       * 如果 sourceList 里引用了 Source，每个 Source 的 visibleStatus 都必须是 Online(1)

### 3.为什么使用fastmcp, 不直接使用官方推荐的mcp sdk呢
