# st-mcp-prompt

SillyTavern 前端扩展：通过提示词注入和 `<tool_call>` 标记解析，实现基于 MCP 的工具调用流程。

## 功能

- 注入工具说明提示词（支持位置/深度）
- 解析模型回复中的 `<tool_call server="..." tool="...">...</tool_call>`
- 调用服务端插件执行 MCP 工具
- 结果反馈模式：
  - 追加到当前消息
  - 注入下一轮提示词
  - 两者都做
- 防重复执行（`message.extra.mcp_processed`）
- 全中文设置界面

## 安装

将本目录复制到：

`public/scripts/extensions/third-party/st-mcp-prompt`

然后重启 SillyTavern。

## 依赖

本扩展依赖服务端插件 `st-mcp-prompt-server`。

如果看到“未找到 MCP Prompt Server 服务端插件”，请检查：

1. 服务端插件是否在实际运行实例的 `plugins/st-mcp-prompt-server`
2. `config.yaml` 是否开启 `enableServerPlugins: true`
3. 是否已重启 SillyTavern
