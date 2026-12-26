# 参与贡献（Contributing）

感谢你对 **Voice Aloud** 的关注！无论是反馈问题、提出功能建议，还是直接提交代码修复，都非常欢迎。

## 反馈 Bug 与功能建议

在提交 [GitHub Issue](https://github.com/AloneAtWar/obsidian-voice-aloud/issues) 前，可以先简单搜索是否有同类记录。反馈 Bug 时尽量附上：

- Obsidian 版本、操作系统（桌面端 / 移动端）与插件版本
- 使用的 TTS 供应商类型（请勿粘贴真实的 API Key）
- 复现步骤与预期行为，如有控制台报错一并提供

## 本地开发

需要 Node.js 20+：

```bash
git clone https://github.com/AloneAtWar/obsidian-voice-aloud.git
cd obsidian-voice-aloud
npm install
npm run dev
```

将构建产物部署到本地测试 vault：

```bash
node deploy.mjs <vault>/.obsidian/plugins/voice-aloud
# 或通过环境变量指定目录
VOICE_ALOUD_PLUGIN_DIR=<vault>/.obsidian/plugins/voice-aloud node deploy.mjs
```

如需反复调试，可在仓库根目录创建 `deploy.local.mjs`（已被 `.gitignore` 忽略）固定自己的本地 vault 路径。

## 代码与审核规范

提交 PR 前请确认以下检查全部通过：

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

并遵循 Obsidian 社区插件开发规范：

- **样式修改**：优先使用 CSS class、Obsidian 的 `setCssStyles()` / `setCssProps()`，避免直接给 `element.style.*` 赋静态字面量（会触发社区自动审核报错 `obsidianmd/no-static-styles-assignment`）
- **DOM 与生命周期**：优先使用 Obsidian 提供的 `createEl` / `registerEvent` / `registerDomEvent` / `window.setTimeout` 等 API，确保卸载清理与弹出窗口兼容
- **数据安全**：切勿提交 `data.json` 或任何含 API Key、个人配置的文件
- **核心逻辑变更**：涉及断句、缓存键、高亮定位、供应商适配器或队列调度时，请补充或更新 `tests/` 下的 Vitest 单元测试

## 提交 Pull Request

1. 从 `main` 分支切出新分支进行修改
2. 保持提交粒度清晰，说明修改背景与验证方式
3. 无需在功能 PR 中手动修改 `manifest.json` / `package.json` / `versions.json` 的版本号，发版会由维护者统一处理

---

## English

Contributions, bug reports, and feature requests are welcome!

### Development Setup

Requires Node.js 20+:

```bash
npm install
npm run dev
```

Deploy to a local Obsidian vault for testing:

```bash
node deploy.mjs <vault>/.obsidian/plugins/voice-aloud
```

### Before Opening a PR

Make sure all checks pass:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

Guidelines:

- Follow [Obsidian Plugin Guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines) (e.g., use CSS classes or `setCssStyles` / `setCssProps` instead of assigning static values to `element.style.*`, and use `window.setTimeout` for popout window compatibility).
- Never commit `data.json` or any API keys / personal settings.
- Add or update Vitest unit tests under `tests/` when changing core logic (sentence splitting, caching, highlighting, TTS providers, or queue scheduling).
- Do not bump version numbers in feature/fix PRs; releases are cut separately from `main`.
