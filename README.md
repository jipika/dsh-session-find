# dsh-session-find

**按会话 ID 一键解析对话流。** 两个入口共用同一条链路：

- `/find <会话ID>` — slash 命令。不带参数时先列最近会话（标题 + ID + 时间，倒序 5 条）。
- `session_find` agent 工具 — AI 自己也能调：不带 `sessionId` 时列最近会话（默认 15 条），带 `sessionId` 返回该会话的对话流。

典型场景：在别的会话里拿到过一个 ID（「去会话 xxx 看看当时的结论」），直接 `session_find({ sessionId: "xxx" })` 就地展开，不用切会话。

## 数据链路

宿主 `sessionQuery` 服务（`@deepseek-ai/dsh-session-query` 公开契约，live-first、replay-validated，v3/v4 JSONL 通吃）：

- `readSession(id)` → 遍历 `events[]`：`user/message`（`data.content[]` text 块，注入型按 `source.kind` 计数）、`assistant/message`（`data.message.content[]`，旧事件回落 `data.stream[]` 的 `*-chunks.texts`）、`tool/call`（`includeTools` 开启时）、`session/title`（取最后一条作标题）。
- `listSessions()` → 倒序、滤掉子代理会话，标题经 `readTitleSnapshots(ids)` 折叠。

## 参数（工具）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `sessionId` | — | 会话 ID；省略则列最近会话 |
| `list` | false | true = 强制列列表不读内容 |
| `limit` | 15 | 列会话条数（1–50） |
| `maxMessages` | 60 | 消息条数上限（1–400） |
| `maxChars` | 400 | 每条消息字符上限（50–8000） |
| `includeTools` | false | 包含 tool/call 行 |
| `includeReasoning` | false | 包含 reasoning（[Thinking] 前缀） |
| `includeInjections` | false | 展开系统注入消息（默认只计数） |

## 边界

- 只读零写入；不触碰会话文件与 `session.lock`。
- `/find` 命令形态上限更紧（列表 5 条、消息 40 条、每条 500 字），避免卡片刷屏。
- ID 校验拒绝路径字符（`/`、`\`、`\0`、`.`、`..`）与超长串。

## 安装（desktop profile）

```bash
cd ~/.dsh/profiles/desktop
# package.json: dependencies 加 "dsh-session-find": "link:../../local-plugins/dsh-session-find"
#               dsh.profile.bundles 加 "dsh-session-find"
~/.dsh/bin/pnpm10 install
# 重启 DSH 生效
```

自测：`cd ~/.dsh/local-plugins/dsh-session-find && npm test`
