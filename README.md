# pi-detour

Pi 扩展：主任务正在运行时，随时打开一条临时支线，只读查阅当前项目并得到回答。只有用户编辑并确认后的结论才会插入原输入框，最后由用户自行发送。

## 功能

- 快捷键 `ctrl+shift+d` 或 `/detour` 打开浮层面板，主线任务继续运行。
- 独立的内存 Agent 与独立请求，不进入主线队列，取消只影响支线。
- 继承主线背景（当前指令 + 上一轮完整问答），不携带草稿、工具日志或思考过程。
- 只读项目工具：`ls`、`find`、`grep`、`read`，限制在项目范围并过滤敏感文件。
- `Ctrl+R` 把选中的已完成回答带入编辑器（`↑`/`↓` 选择回答），确认后只插入一次，不自动发送。
- `Ctrl+Y` 重试失败或中断的上一轮；`Ctrl+S` 停止当前回答；`Ctrl+T` 结束支线。

## 安装

```bash
pi install ./            # 或单次加载：pi -e ./src/index.ts
```

详见 [`docs/usage.md`](docs/usage.md)、[`docs/limits.md`](docs/limits.md)、[`docs/context.md`](docs/context.md)。

## 开发

```bash
npm test          # vitest 全部用例
npm run typecheck # tsc --noEmit
```

测试使用受控模拟模型（`tests/helpers.ts`）与临时项目，不调用真实模型服务。

## 兼容性

- `@earendil-works/pi-coding-agent` 1.10.0（宿主包作为 peerDependencies）
- Node.js ≥ 22（开发环境 v26.15.1）

## 许可证与来源

本扩展为独立实现（MIT，见 `LICENSE`），仅复用 Pi 宿主包本身（MIT）提供的扩展 API；
四个只读工具的名称与参数风格参照 Pi 内置只读工具，但执行层为独立实现，未复制其源代码。
