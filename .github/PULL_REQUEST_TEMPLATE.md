## 改动说明

- 解决的问题 / 新增的功能：
- 关键实现与边界处理：

## 验证方式

- [ ] `node web/scripts/check-pr-contract.mjs`
- [ ] `npm --prefix web run lint`
- [ ] 前端单元测试（`web/src/**/*.test.ts`）与 `npm --prefix web run build`
- [ ] `npm --prefix worker run typecheck` 与 `npm --prefix worker test`（如涉及 `worker/` 或 `shared/`）
- [ ] 对应浏览器实测脚本或手动验证

## 合规核对

- [ ] 使用 2 空格缩进，未包含无关文件、IDE 配置或敏感信息
- [ ] 新增界面文案已同步更新 `shared/messages.json`
- [ ] 未破坏 `web/fonts/licenses.html` 等静态页面
