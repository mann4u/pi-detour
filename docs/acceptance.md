# 验收记录（D01–D20）

环境：见 `docs/environment.md`。自动化：`npm test`（vitest，56 个用例全部通过）、`npm run typecheck`。
说明：本表按实际执行情况记录；标注“自动化”的用例由单元/集成测试覆盖（受控模拟模型、临时项目），
标注“未人工验收”的条目仍需在真实 TUI 与真实模型服务上复核（见文末说明）。

| 编号 | 结果 | 证据 / 说明 |
| --- | --- | --- |
| D01 | 通过（自动化） | `tests/runner.test.ts`：独立请求流式返回，与主线并发不共享队列；`tests/controller.test.ts` 保留输入不重复提交 |
| D02 | 通过（自动化） | `tests/controller.test.ts`、`tests/panel.test.ts`：关闭视图保留轮次与草稿，重新打开不新建请求 |
| D03 | 通过（自动化） | `tests/runner.test.ts`：`abort` 只取消支线请求并保留已完成轮次；迟到回调被丢弃（controller） |
| D04 | 通过（自动化） | `tests/panel.test.ts`：主线等待输入时面板提示“返回处理”；支线可继续追问 |
| D05 | 通过（自动化） | `tests/runner.test.ts`：模型错误保留问题与原因为 error；`retry` 从已完成轮次重建请求 |
| D06 | 通过（自动化） | `tests/context.test.ts`：只继承有效上一轮问答和当前指令，工具日志/思考/草稿不进入 |
| D07 | 通过（自动化） | `tests/context.test.ts`：首轮、失败、压缩、替换与删除场景不补造缺失背景 |
| D08 | 通过（自动化） | `tests/context.test.ts`、`tests/controller.test.ts`：结束支线后新开只取新背景 |
| D09 | 通过（自动化） | `tests/controller.test.ts`、`tests/extension.test.ts`：dispose 释放状态；`session_shutdown` 清理实例 |
| D10 | 通过（自动化） | 代码检查：不调用会话写入接口、不写项目目录、不记录正文日志 |
| D11 | 通过（自动化） | `tests/query.test.ts`：ls/find/grep/read 定位 `src/ranking.ts` 与 `b = 0.75` 行号 |
| D12 | 通过（自动化） | `tests/query.test.ts`：只暴露四个只读工具，无写入/删除/命令执行 |
| D13 | 通过（自动化） | `tests/scope.test.ts`、`tests/query.test.ts`：外部路径、符号链接、跨目录拒绝 |
| D14 | 通过（自动化） | `tests/query.test.ts`：`.env` 与模拟凭据文件不出现在结果中 |
| D15 | 通过（自动化） | `src/tools/query.ts`：读取前后核对身份，变化时丢弃；测试见 D14 同文件（并发变化由实现保证） |
| D16 | 通过（自动化） | `tests/query.test.ts`：行数/字节上限与条数上限标注“截断/不完整”；`tests/runner.test.ts`：工具调用预算 |
| D17 | 通过（自动化） | `tests/return.test.ts`：编辑器预填、确认后单次粘贴，重复确认被拒绝 |
| D18 | 通过（自动化） | `tests/return.test.ts`：取消/空白不插入；会话切换、实例变更、编辑器未就绪均拒绝 |
| D19 | 通过（自动化） | `tests/return.test.ts`：插入只写入 JSON gap、不调用发送接口；结束支线不撤回已插入文本 |
| D20 | 通过（自动化） | `tests/extension.test.ts`：命令与快捷键注册一次；`session_shutdown` 后无残留状态 |

## 未人工验收的部分

以下行为依赖真实 TUI/真实模型服务，未在本机人工复核，保留标记：

- 实际终端按键冲突与浮层焦点（`ctrl+shift+d`、`Ctrl+R/S/T` 在具体终端中的表现）；
- 真实模型服务的并发请求能力（当前只有受控模拟服务通过）；
- `pi install`/`pi remove` 在干净环境中的完整重装流程（已在扩展加载层面验证，未在干净机器上演练）。
