# 验收记录（D01–D20）

环境：见 `docs/environment.md`。自动化：`npm test`（vitest，全部用例通过）、`npm run typecheck`。
说明：本表按实际执行情况记录；标注“自动化”的条目由单元/集成测试覆盖（受控模拟模型、临时项目），
未在真实终端或真实模型服务上人工复核的部分列在文末。

| 编号 | 结果 | 证据 / 说明 |
| --- | --- | --- |
| D01 | 通过（自动化） | `tests/runner.test.ts`：独立请求流式返回，不共享主线队列；`tests/controller.test.ts` 忙碌时保留追问不重复提交；`tests/integration.test.ts` 主线忙碌时发问 |
| D02 | 通过（自动化） | `tests/integration.test.ts`：关闭视图保留回答，重新打开不新建请求；`tests/panel.test.ts`：追问草稿跨关闭保留 |
| D03 | 通过（自动化） | `tests/runner.test.ts`：`abort` 只取消当前请求；`tests/controller.test.ts`、`tests/integration.test.ts` 保留已完成轮次，迟到回调被丢弃 |
| D04 | 通过（自动化） | `tests/panel.test.ts`、`tests/integration.test.ts`：主线等待输入时提示返回处理，本扩展自身对话框不会误报 |
| D05 | 通过（自动化） | `tests/runner.test.ts`：模型错误保留问题与原因；`tests/controller.test.ts`、`tests/panel.test.ts`：重试从已完成轮次重建请求（Ctrl+Y），丢弃半段回答 |
| D06 | 通过（自动化） | `tests/context.test.ts`：只继承当前指令与上一轮有效问答，工具日志/思考/草稿不进入 |
| D07 | 通过（自动化） | `tests/context.test.ts`：首轮、失败、压缩、替换与删除场景不补造缺失背景 |
| D08 | 通过（自动化） | `tests/controller.test.ts`、`tests/integration.test.ts`：结束支线清空临时状态，重新开启不保留旧问答 |
| D09 | 通过（自动化） | `tests/controller.test.ts`：dispose 释放状态并使在途请求失效；`tests/integration.test.ts`：`session_shutdown` 后释放旧实例；取消切换不触发 shutdown 时支线保留 |
| D10 | 通过（自动化） | `tests/hygiene.test.ts`：源码中不调用会话写入/发送接口，不写项目文件，不输出正文日志 |
| D11 | 通过（自动化） | `tests/query.test.ts`：ls/find/grep/read 定位示例文件、行号与参数值 |
| D12 | 通过（自动化） | `tests/query.test.ts`：只暴露 ls/find/grep/read 四个只读工具，无写入/删除/命令执行 |
| D13 | 通过（自动化） | `tests/scope.test.ts`、`tests/query.test.ts`：外部路径、符号链接、跨目录与敏感文件拒绝；显式项目根路径可查询 |
| D14 | 通过（自动化） | `tests/query.test.ts`：`.env` 与模拟凭据文件不出现在结果中 |
| D15 | 通过（自动化） | `tests/query.test.ts`：`fileIdentityChanged` 与 `readFileRange` 在读取前后核对身份，变化时丢弃结果并提示重读 |
| D16 | 通过（自动化） | `tests/query.test.ts`：行数/字节与匹配条数上限并标注“截断/不完整”；`tests/runner.test.ts`：工具与模型请求预算，达上限停止循环 |
| D17 | 通过（自动化） | `tests/return.test.ts`：编辑器预填、确认后单次粘贴，重复确认被拒绝；`tests/panel.test.ts`：可在多条回答间选择并带回 |
| D18 | 通过（自动化） | `tests/return.test.ts`：取消/空白不插入；会话切换、实例变更、编辑器未就绪均拒绝；`tests/integration.test.ts`：取消编辑后回到面板，主线草稿不动 |
| D19 | 通过（自动化） | `tests/return.test.ts`、`tests/integration.test.ts`：确认只调用一次插入接口，不调用发送/排队接口；结束支线不撤回已插入文字 |
| D20 | 通过（自动化，部分） | `tests/loading.test.ts`：扩展可被 Pi 加载并注册 `/detour` 与快捷键（无重复注册）；`tests/extension.test.ts`：命令、快捷键与生命周期处理器注册正确 |

## 未人工验收的部分

以下行为依赖真实终端或真实模型服务，未在真实环境人工复核，保留标记：

- 具体终端中的按键冲突、浮层焦点与中文输入法（自动化使用 pi-tui 组件与模拟 TUI 渲染）；
- 真实模型服务的并发请求与限流表现（自动化仅使用受控模拟模型）；
- `pi install` / `pi remove` 在干净机器上的完整重装与卸载流程（已自动验证扩展加载与注册，未实际执行安装/卸载）。
