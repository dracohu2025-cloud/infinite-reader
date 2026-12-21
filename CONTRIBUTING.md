# 参与贡献（Contributing）

欢迎向 Infinite Reader 提交 Issue 和 Pull Request！为了保证改动可以顺利通过 CI 并同步上线，请在提交 PR 前核对以下约定。

## 代码规范

- **缩进与格式**：统一使用 **2 空格** 缩进，遵循现有 TypeScript / React / CSS 风格。
- **前端 Lint**：提交前运行 `npm --prefix web run lint`（`oxlint`），确保无报错与新增警告。
- **国际化文案**：所有面向用户的界面文本通过 `t("...")` 包裹，并在 [`shared/messages.json`](./shared/messages.json) 中成对补齐 `[中文, English]` 译文。
- **保护静态入口与目录结构**：
  - 请勿删改 [`web/fonts/licenses.html`](./web/fonts/licenses.html) 的内联样式或将其 `*-OFL.txt` 相对链接改为 `../public/`。
  - 请勿提交 IDE 配置（如 `.idea/`）、`.DS_Store`、密钥文件、本地 `.env`/`.dev.vars`、额外的 `.epub` 样书或在仓库根目录新增未约定文件。

## 提交前本地验证

在仓库根目录执行以下命令：

```bash
# 1. 仓库契约与静态页检查
node web/scripts/check-pr-contract.mjs

# 2. 前端 Lint、单元测试与构建
cd web
npm run lint
find src -name '*.test.ts' -print0 | sort -z | xargs -0 node --experimental-transform-types --test
npm run build
cd ..

# 3. Worker 类型检查与全量测试
cd worker
npm run typecheck
npm test
```

如果改动涉及阅读器交互或书架逻辑，建议在 `web/scripts/` 中运行对应的浏览器检查脚本（或在新增功能时补充相应测试）。

## Pull Request 建议

- 在创建 PR 时，建议保持勾选 **Allow edits by maintainers**，以便维护者在合并前协助补齐小幅样式、文案或边界测试。
- PR 描述中简述改动动机、影响范围及验证结果。

## 部署与分支同步约定

- 生产发布统一通过 `origin/main` → [CI 检查](./.github/workflows/ci.yml) → [Release 工作流](./.github/workflows/release.yml) 完成，避免线上代码与仓库主分支漂移。
- 若因紧急排查或验证从本地工作区直接部署了前端或 Worker（包括已执行的 D1 迁移），**部署后必须立即提交并合并到 `origin/main`**，禁止让生产环境长期包含未提交或未合并的改动，以免后续触发 `release.yml` 时覆盖回退已上线功能。
- 多 worktree 或并行开发时，在触发 `release.yml` 前先核对主工作区及各活跃分支是否仍有未合并的线上改动。
