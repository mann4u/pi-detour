# 演示仓库

只用于演示支线功能的最小示例，不含任何真实项目代码。

- `src/ranking.ts`：BM25 排序与 `DEFAULTS.b = 0.75`（演示里“参数在哪里设置”问题的答案）。
- `src/search.ts`：调用 `score` 的检索入口。

配合 `/detour 这个项目在哪里设置归一化参数？` 使用：支线应回答 `src/ranking.ts` 中的 `DEFAULTS`（`b` 参数）。
