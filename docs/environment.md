# 环境记录

实测环境（开发与测试机）：

- Pi：`@earendil-works/pi-coding-agent` 1.10.0（`pi --version` 输出 1.10.0）
- 宿主包：`@earendil-works/pi-agent-core` 1.10.0、`@earendil-works/pi-ai` 1.10.0、`@earendil-works/pi-tui` 1.10.0、`typebox` 1.4.10
- 运行时：Node.js v26.15.1、npm 11.21.3
- 系统：macOS 27.4（Darwin 27.4.0，arm64）
- 终端：`TERM=xterm-256color`（tmux/常规终端，支持真彩与按键序列）
- 测试框架：vitest 5.1.2、TypeScript 5.9.3
- 模型配置（主线）：`magpie / auto/deepseek-flash`，thinking 级别 `high`（本机设置；并发实测需按此配置复核）

说明：自动化测试使用受控模拟模型（`tests/helpers.ts` 的 `textStream` / `toolCallStream`），
不依赖真实模型服务；真实模型并发在本机未验证，已在验收记录中保留标记。
