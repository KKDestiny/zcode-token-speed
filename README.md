# token-speed

在 ZCode 输入框下方的 `composer.status` 状态行实时显示当前 AI 回复速度（`tok/s`）。

## 功能

- 订阅扩展 API：`ctx.models.onDidGenerate`
- 流式生成时显示实时输出速度，例如 `183 tok/s`
- 本轮结束后保留本轮平均输出速度
- 悬停 tooltip 显示：实时/平均说明、输出 tokens、首 token 耗时
- 按 `sessionId` 绑定，只在对应会话的输入框下方显示
- 注册命令：`noop`（作为 `composer.status` item 的 target）

## 目录

```text
token-speed/
  .zcode-plugin/plugin.json   # 插件清单与 UI slot 声明
  extension.js                # 扩展入口与逻辑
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

修改 `extension.js` 或 `.zcode-plugin/plugin.json` 后，在 ZCode 中：

1. 按 `Cmd+K`
2. 搜索并执行「重新加载扩展」（`Reload extensions`）

无需重启 ZCode。扩展宿主日志可在 `~/.zcode/v2/logs/` 查看。

## ZCode 扩展 API 说明

- 适用客户端：ZCode Desktop 4.2.1
- 当前扩展 API 版本：`1.4.0`
- `plugin.json` 中必须声明 `extension.engines.zcode`，例如 `"^1.4.0"`
- 插件清单格式：`.zcode-plugin/plugin.json`
- 当前用到的扩展能力：
  - `extension.activationEvents`: `["onAvailable"]`
  - `extension.contributes.commands`: 声明命令
  - `slots.composer.status`: 输入框下方状态行插槽
  - 运行时 API：`ctx.commands.register`、`ctx.slots.update`、`ctx.models.onDidGenerate`

> 注意：这是从 ZCode 客户端内部确认的扩展机制，并非 VS Code `.vsix` 插件体系；它与 Agent Plugin（skills / commands / hooks / MCP / agents）共用 `.zcode-plugin/plugin.json`，但属于独立的 extension-host 代码扩展。

## 排障

- 扩展未激活：检查 `~/.zcode/v2/logs/` 中是否有 `extension resolved`、`extension incompatible` 或 `manifest item unusable` 日志
- `engines.zcode` 版本不匹配时，host 日志会显示实际提供的扩展 API 版本
- 修改 `~/.zcode/cli/config.json` 前建议先备份
