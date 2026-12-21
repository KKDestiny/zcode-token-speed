# token-speed

在 ZCode 输入框下方的 `composer.status` 状态行实时显示当前 AI 回复速度，并记录最近几轮的输出统计。

## 功能

- 状态行显示速度图标（`gauge`）与当前速度
- 正在生成时：实时平均输出速度，例如 `183 tok/s`
- 没有生成时：显示 `—`，不残留上一轮速度
- 点击状态项：打开「输出速度」扩展视图页面
  - 顶部：最近一轮的平均输出速度、首 Token 耗时、输出 Tokens、模型（进行中时显示当前这一轮）
  - 分割线下方提供两个 Tab：**当前会话** / **全部会话**（默认当前会话）
    - 每个 Tab 分别展示该范围的：
      - **Token 使用量**：总输出 Tokens、累计轮次、平均每轮 Tokens
      - **按模型统计**：模型、轮次、Tokens 占比、平均速度、平均首 Token，并带「合计」汇总行
      - **最近几轮**：每轮时间、模型、平均速度、首 Token、输出 Tokens
    - 当前会话的「最近几轮」默认显示 20 轮，可点击「加载更多」每次再加载 20 轮，直到全部加载完显示「已经到底了」
    - 全部会话的「最近几轮」最多展示最近 20 轮
  - 页面每 800ms 刷新一次
- 历史数据按 `sessionId` 分别保存在扩展自己的 dataPath 目录：
  - 持久化文件：`<plugin dataPath>/stats.json`
  - 当前本机位置：`~/.zcode/cli/plugins/data/token-speed@inline/stats.json`
  - 每个会话保留最近 500 轮明细，最多保留 200 个会话
  - 另存一份不随明细裁剪的累计统计 `usage`：总输出 Tokens、总轮次、按模型累计（轮次、Tokens、速度/首 Token 平均）
  - 每轮记录：`requestId`、平均速度、首 Token、输出 Tokens、模型、provider、完成时间
  - 说明：当前 ZCode 扩展 API 的 `models.onDidGenerate` 只提供输出 Tokens（`outputTokens`），拿不到输入 Tokens / 缓存 Tokens，因此页面统计的是「输出 Tokens」；汇总也按这个口径计算

## 目录

```text
token-speed/
  .zcode-plugin/plugin.json   # 插件清单、命令、视图与 UI slot 声明
  extension.js                # 扩展入口、统计存储与事件处理
  view.html                   # 输出速度统计页面（MCP Apps 视图页面）
  package.json                # ESM 模块声明
```

## 安装与启用

ZCode 通过 `~/.zcode/cli/config.json` 的 `plugins.dirs` 加载本地扩展目录：

```json
{
  "plugins": {
    "dirs": [
      "/Volumes/workplace/workstation/extensions-zcode/token-speed"
    ]
  }
}
```

## 开发与热更新

修改 `extension.js`、`plugin.json` 或 `view.html` 后，在 ZCode 中：

1. 按 `Cmd+K`
2. 搜索并执行「重新加载扩展」（`Reload extensions`）

无需重启 ZCode。扩展宿主日志可在 `~/.zcode/v2/logs/` 查看。

## ZCode 扩展 API 说明

- 适用客户端：ZCode Desktop 4.2.1
- 当前扩展 API 版本：`1.4.0`
- `plugin.json` 中必须声明 `extension.engines.zcode`，例如 `"^1.4.0"`
- 使用的扩展能力：
  - `extension.activationEvents`: `["onAvailable"]`
  - `extension.contributes.commands`: `open-history`
  - `extension.contributes.views`: `history` 扩展视图
  - `slots.composer.status`: 输入框下方状态行插槽
  - 运行时 API：`ctx.commands.register`、`ctx.views.register`、`ctx.views.open`、`ctx.slots.update`、`ctx.models.onDidGenerate`

> 注意：这是从 ZCode 客户端内部确认的扩展机制，并非 VS Code `.vsix` 插件体系；它与 Agent Plugin（skills / commands / hooks / MCP / agents）共用 `.zcode-plugin/plugin.json`，但属于独立的 extension-host 代码扩展。

## 已知限制

- ZCode 扩展 API 目前只提供自定义扩展视图（在右侧面板打开），没有向 `composer.status` 注入自定义弹出层的接口，所以点击后的统计页面是在侧边面板打开的扩展视图，而不是原生底部弹层。

## 排障

- 扩展未激活：检查 `~/.zcode/v2/logs/` 中是否有 `extension resolved`、`extension incompatible` 或 `manifest item unusable` 日志
- `engines.zcode` 版本不匹配时，host 日志会显示实际提供的扩展 API 版本
- 视图页面连接失败时：检查日志里是否有 `extension-view prepared` / `extension-view page initialized`
- 修改 `~/.zcode/cli/config.json` 前建议先备份

## License

[MIT](./LICENSE)
