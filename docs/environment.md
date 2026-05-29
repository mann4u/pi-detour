# 环境记录

验证与记录时的目标环境：

- Pi：`@earendil-works/pi-coding-agent` 1.10.0（`pi --version` 输出 1.10.0）
- 宿主包：`@earendil-works/pi-agent-core` 1.10.0、`@earendil-works/pi-ai` 1.10.0、`@earendil-works/pi-tui` 1.10.0、`typebox` 1.4.10
- 运行时：Node.js ≥ 22（验证时 v26.15.1）、npm
- 终端：支持 ANSI 真彩与按键序列的常规终端（`TERM=xterm-256color`）
- 测试：vitest 5.1.2、TypeScript 5.9.3

**许可证来源。** Pi 宿主包与 typebox 均为 MIT 许可；本扩展为 MIT 许可，见根目录 `LICENSE`。
四个只读工具为独立实现，只复用 Pi 扩展 API 与工具参数的命名风格，未复制宿主源码。

自动化测试使用受控模拟模型（`tests/helpers.ts` 的 `textStream` / `toolCallStream`），
不调用真实模型服务；真实模型并发未人工验证，见 `docs/acceptance.md`。
