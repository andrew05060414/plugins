# Codex Web GPT

`codex-web` 把 Magpie 的 Responses 请求交给同一台电脑上运行的 [Codex Web GPT 6.2.2](https://github.com/miuuyy/codex-chatgpt-web/tree/v6.2.2)。它是非官方接入，使用网页版账号的额度。浏览器和登录验证由启动器负责。插件不操作日常浏览器，不导入 Cookie，不管理 Codex 路由或系统服务。

## 首次使用

1. Windows 默认安装位置可双击 `start-isolated.cmd`。它只给启动器子进程设置 `CODEX_HOME`，指向启动器目录下的 `codex-home-magpie`，让「安装模型」写入单独的 Codex 配置。以后也用此入口。**直接打开原启动器再安装模型可能覆盖现有 Codex 路由。** 若已有其他路由安装记录或提示要覆盖现用配置，请先停下。
2. 在启动器选择自动模式，用「打开登录」在内置浏览器里登录 ChatGPT，按向导运行冒烟测试并安装模型。仅聊天用浏览器模式即可，无需配置 MCP。保持启动器运行。默认 `GET http://127.0.0.1:17841/healthz` 应返回 `service: codex-chatgpt-web` 和 `status: ok`。
3. 在仓库根目录运行以下命令。第二条只在 Magpie 登记本机连接，不会登录 ChatGPT 或验证账号。已经登记过就不必重复。

```sh
magpie plugin add ./packages/codex-web
magpie plugin login codex-web
```

刷新 Magpie 的模型列表，选择 `codex-web/gpt-6.2-sol` 等实际列出的模型，发送简短的测试消息。卸载时执行 `magpie plugin logout codex-web` 和 `magpie plugin rm ./packages/codex-web`。

## 接口和限制

- 提供商使用 `@ai-sdk/openai`。`POST /v1/responses` 的 `model` 会变成 `chatgpt-web/<id>`。保留 `input`、`stream` 和连续对话字段，直接返回 JSON 或 SSE 字节流。只向 `127.0.0.1` 发送请求，不转发客户端凭据或跟随重定向。启动器要求每个请求带 Codex 的轮次编号：Codex 自带的原样保留，其他客户端由插件生成，每次请求是一个独立网页对话。未运行时返回 503。Pro 请求发出后若失败一律返回 400，避免客户端或网关自动重发、重复扣次数。仅健康检查有 3 秒超时。
- [原生模型目录](https://github.com/miuuyy/codex-chatgpt-web/blob/v6.2.2/src/native-passthrough.ts) `GET /v1/models` 需要 Codex Bearer，返回的 `models` 混有原生模型和网页版 `slug`。网页版推理无需此凭据。插件不调用该目录，也不读取 Codex 凭据。它按[启动器的模型规则](https://github.com/miuuyy/codex-chatgpt-web/blob/v6.2.2/src/chatgpt-web-models.ts)映射本机 `~/.codex-chatgpt-web/config.json` 中的端口、交互模式、上下文和账号能力标记；支持 `CODEX_CHATGPT_WEB_HOME`。不保存或输出配置内容。升级启动器后，新增型号需更新映射。
- Sol 支持 Medium、High 和账号开放的 Extra High。Instant 固定 Low，Pro 固定 Max；无 Sol 的账号列出 Luna，Medium 对应 Think。输出预算按 8192 估算。账号变更后先在启动器重新检测，再刷新 Magpie。未配置、手动模式或没有对应权限时不提供该模型。插件不声明本地工具能力。
- 每条 Pro 消息在发送前记入启动器目录下的 `pro-usage.jsonl`，自然月内满 15 条（环境变量 `CODEX_WEB_PRO_LIMIT` 可改）即拒绝。这只是本机计数：网页上手动发的消息不在其中，ChatGPT 的实际重置日也可能不同。
