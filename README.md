# OpenCode 本地网关（opencode-local-gateway）

把 [`dsh-opencode-bridge`](https://github.com/Vikrant-Aleph/dsh-opencode-bridge) v1.3.1 的 `LlmAdapter` 抽出来，改成一个**独立运行的本地 HTTP 网关**：对客户端提供 OpenAI 兼容接口，对上游继续按官方 OpenCode 客户端的形状请求 `https://opencode.ai/inference/v1`。

DSH 插件形态被去掉了：不再依赖 `@deepseek-ai/*` 包，不再需要 DSH 宿主，工具执行、会话历史、权限都由调用方客户端负责。

两种用法：

- **独立进程**：`npm start`，任何 OpenAI 兼容客户端填 `http://127.0.0.1:8787/v1`（见下文「快速开始」）。
- **AiCode 插件**：装进 AiCode 后由宿主常驻托管，自动注册为提供商并同步模型（见下文「作为 AiCode 插件」）。

## 作为 AiCode 插件

仓库根目录就是插件根：`plugin.json` 是清单，`dist/main.cjs` 是插件运行时，`dist/gateway.cjs` 是打包后的网关本体（作为子进程运行），`dist/pages/` 是侧栏配置页。

### 构建与打包

```bash
npm install
npm run build
```

| 产物 | 作用 |
| --- | --- |
| `dist/main.cjs` | 插件入口：守护网关子进程、注册提供商、同步模型 |
| `dist/gateway.cjs` | 网关本体（含 undici / socks；`wreq-js` 保持 external） |
| `dist/pages/*` | 侧栏页面：状态、启停、代理、模型、日志 |

包根必须直接是 `plugin.json`，且包内路径只能是正斜杠。Windows 的 `Compress-Archive` 会写出 `dist\main.cjs` 这类反斜杠条目，宿主会以「压缩包内有不安全的路径」拒收，所以统一用仓库脚本：

```bash
npm run package
```

产物为 `{id}_{version}.zip`；脚本会自检路径、文件数、单文件大小与解压总量。Linux/macOS 也可以用 `zip -r`（它写正斜杠），但不要用 PowerShell 的 `Compress-Archive`。

### 侧载

1. 「设置 → 插件」右上角设置里开启「开发者侧载」。
2. 把整个项目目录放到 `~/.aicode/plugin-dev/opencode-gateway/`。
3. 在「开发中」里安装并启用。
4. 打开插件详情执行「准备依赖」：宿主按 `package.json` + lockfile 以 `npm ci --omit=dev` 安装 `wreq-js`（原生绑定，不能打进压缩包）。

### 运行行为

- 默认监听 `127.0.0.1:5200`（独立进程模式仍是 `8787`）；**监听端口和上游 API 地址都可以在侧栏修改**（端口范围 1024–65535）。
- 默认端口和“期望的提供商端口”都直接读 `plugin.json` 里 `providers[].baseUrl` 的端口。长期使用别的端口时，把那一处改成 `http://127.0.0.1:5300/v1` 后重新打包安装即可，代码里没有第二处要改。
- 宿主没有读取或修改提供商地址的接口，`providers[].baseUrl` 是常量。把端口改成非清单端口后，需要到「设置 → 提供商 → OpenCode 免费网关」手动把 Base URL 改成面板显示的 `http://127.0.0.1:<端口>/v1`。**不需要点确认按钮**：网关会统计插件自身之外的 `/v1` 请求并记录请求的 Host，宿主第一次请求到达就证明地址已经对上，面板的提示自动收起，并显示“宿主请求 `http://127.0.0.1:<端口>/v1`”。在那之前没有任何办法判断宿主填了什么，所以提示会保留。
- 端口被**本插件残留的网关进程**占用时，启动前会自动结束它并重试；只有其他插件/服务占用同一端口才会报错。
- 提供商条目由宿主在**启用/安装**时按清单创建；手动删除后运行时无法重建，需要到「设置 → 插件」停用再启用本插件（或重新安装）。
- 网关只监听回环地址，**插件模式不校验本地 key**：宿主在拉取模型等场景不会带凭据，而这个固定字符串本来也不是安全边界。`ocg-local` 只写入提供商条目，满足宿主要求非空密钥的检查。
- `app.started` 时按「随 App 启动」设置自动拉起；侧栏面板可启停、重启、改端口/上游/代理、看日志。
- 启动后拉取 `/v1/models`，把模型补进提供商 `opencode`；新模型用「同步到提供商」刷新。
- 运行数据在宿主注入的 `AICODE_DATA_DIR`（默认 `~/.aicode/plugins/data/namsiz.opencode-gateway/`），网关日志是同目录的 `gateway.log`。
- 端口、上游地址、代理修改后需要重启网关才生效。

### 依赖（wreq-js）

`wreq-js` 是原生模块，不能打进压缩包。宿主「准备依赖」如果静默失败，打开插件侧栏的「依赖」卡片：

- 显示 Node、平台/架构、npm 版本、`node_modules` 是否存在，以及 `wreq-js` 的真实加载错误（不再只显示一句“普通 fetch 传输”）。
- 「安装依赖」在插件目录后台执行 `npm install --omit=dev`，先走 `registry.npmmirror.com`，失败再走官方源；页面每 2 秒轮询进度并显示 npm 原始输出。冷启动可能要几分钟，关掉页面不会中断，重新打开会接着显示。
- 装好后重启网关，摘要里的 `transport` 应变成 `bun/wreq`。

这一步需要容器内有 npm 和可用网络；容器没有 npm 时卡片会直接说明。

### 免费额度用尽后用自己的 API Key

免费通道（不填 Key）按**出口公网 IP** 限额，用尽后上游返回 `429 FreeUsageLimitError`。改成用自己的额度：

1. 在 `https://opencode.ai/zen` 登录并创建 API Key（Zen 按量计费）。
2. 插件页把「上游 API 地址」改成 `https://opencode.ai/zen/v1`。
3. 在「上游 API Key」填入 Key 并保存。
4. 重启网关。

之后网关以 `Authorization: Bearer <key>` 请求 Zen。`*-free` 模型在 Zen 下仍然免费，但额度按账号和模型分别计算；某个模型用尽后换另一个 `-free` 模型即可。

Key 存在宿主的加密存储（`host.secrets`）里，不写 `settings.json`，通过环境变量传给网关子进程，不出现在命令行。只填 Key 而不改上游地址不会生效——免费通道不按 Key 计费，面板会提示。

发布到商店前，把 `plugin.json` 里的 `id`、`publisher`、`repository` 换成自己的 GitHub 账号/仓库；`id` 发布后不可修改。

### 发布 Release

推送 `v<version>` tag 会触发 `.github/workflows/release.yml`：安装依赖、类型检查、构建、打包，并把 `{id}_{version}.zip` 作为 Release 资产上传。也可以在仓库的 Actions 页手动运行 `release` 并填写 tag。tag 必须与 `plugin.json` 的 `version` 一致（`v0.1.0` 对应 `0.1.0`）。

## 快速开始

要求 Node.js ≥ 20.18.1（建议 22/24 LTS）。

```bash
npm install
npm run build
npm start
```

启动后默认监听 `http://127.0.0.1:8787`：

```text
listening   http://127.0.0.1:8787/v1
models      http://127.0.0.1:8787/v1/models
chat        http://127.0.0.1:8787/v1/chat/completions
```

### 客户端填法

| 项 | 值 |
| --- | --- |
| Base URL / API 地址 | `http://127.0.0.1:8787/v1` |
| API Key | 未设置 `--api-key` 时随便填（例如 `sk-local`） |
| 模型 | 先 `GET /v1/models` 取列表，例如 `big-pickle`、`deepseek-v4.1-flash-free` |

```bash
curl http://127.0.0.1:8787/v1/models

curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

### 关于 wreq-js（重要）

`wreq-js` 是运行期依赖（它自己的各平台原生绑定是 optional），**实测必需**。它提供与官方客户端一致的 BoringSSL 握手 / HTTP/1.1 指纹。

本机实测结果：同一份请求体、同一出口 IP，普通 `fetch`（Node 自带的 HTTP/2 + OpenSSL 指纹）返回 `429 FreeUsageLimitError`；换成 `wreq-js` 后立即 `200` 并正常输出。也就是说，缺少原生绑定时网关仍能启动，但免费通道大概率会拒绝请求。

`npm install` 会尝试安装 `wreq-js`。如果它没有装上（例如平台没有预编译包），执行：

```bash
npm install wreq-js
```

启动横幅里的 `transport` 会显示 `bun/wreq` 或 `fetch`，据此确认。

## 为什么还需要伪装

这个免费通道不是标准 OpenAI API：它要求请求看起来来自官方 OpenCode 客户端。网关保留了插件里已经被实测验证的部分：

- `User-Agent: opencode/latest/2.2.0/cli`；
- `x-opencode-client`、`x-opencode-project`、`x-opencode-session*` 等会话头，`ses_` id 使用官方 CLI 的 48 位时间编码；
- `b3` / `traceparent` 追踪对；
- 系统提示尾部必须有 `<env>` 块（工作目录、git 根、平台、临时目录偏好）；
- 至少声明一个工具；工具名只能含 `[a-z0-9]`，否则会被当作免费额度耗尽拒绝；
- 请求体键序与官方编码器一致：`model, messages, tools, stream, stream_options, max_completion_tokens, …`；
- 小请求的 `max_completion_tokens` 抬到目录默认值（32000），并按模型输出上限截断。

## 与插件的差异

| 插件（DSH） | 本地网关 |
| --- | --- |
| DSH 的 `LlmAdapter`，进程内调用 | 独立 HTTP 服务，任意 OpenAI 兼容客户端可用 |
| 会话来自 DSH，会话 id 稳定 | 用 `x-session-id` / `x-conversation-id` 头，或按「模型 + 首条用户消息」哈希归属；LRU 256 条 |
| Code Mode：只声明 `execute`，工具目录进系统提示，由 DSH 执行 | **不支持**：网关无法替客户端执行代码，改为直接声明调用方的工具 |
| 工具目录由 DSH 提供 | 调用方在 `tools` 里声明；名称归一化后映射回原名 |
| 上下文精简（清历史思考） | 不适用：网关不保存历史，历史由客户端回传 |
| 设置页 / 诊断页 | CLI 参数 + `OCG_*` 环境变量 |

### 工具与 `tool-mode`

调用方声明的工具会先转成网关接受的名字（`Read_File` → `readfile`），模型返回调用时再还原成 `Read_File`。历史消息里的 `tool_calls.name` 也会做同样映射。

**被官方识别的名字（`read`、`write`、`edit`、`glob`、`grep`、`webfetch`、`websearch`、`skill`、`shell`、`execute`、`subagent`、`question`）永远不直接使用。** 上游会拿这些名字去比对官方工具的参数形状，参数对不上就返回 `FreeUsageLimitError`（实测：CodeBuddy 的 `read({file_path})`、`skill({skill,command,args})` 都被拒，改成 `readtool`/`skilltool` 后立即通过）。因此调用方的同名工具会重命名为 `<name>tool`（`read` → `readtool`），网关上再固定附加一个已知可过闸的 `read` 锚点。模型看到的是 `readtool` + 调用方自己的 schema，调用参数不需要改写；返回给客户端时名字还原为 `read`。

如果模型误调了锚点 `read`，该调用会被**丢弃**（客户端没有这个工具）。

上游对大而复杂的工具块不友好。`--tool-mode` 控制处理方式：

- `full`：原样声明；
- `lean`：描述截断到 160 字符，并删除参数 schema 里所有 `description` / `$schema` / `examples`；
- `auto`（默认）：工具数 > 16 或声明 JSON > 6 KB 时自动转 `lean`。

`lean` 会牺牲一部分工具选择质量，但比整轮被拒好。

### 图片

按目录声明的 `input_modalities` 判断：模型支持图片时以 `image_url` 原样转发；不支持则替换成 `[image omitted: model is text-only]`。单请求保留的 base64 总量超过 `--max-image-bytes`（默认 8 MB）后，剩余图片降级为文本。

## 配置

优先级：CLI 参数 > `OCG_*` 环境变量 > 默认值。

| 参数 | 环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `--host` | `OCG_HOST` | `127.0.0.1` | 监听地址 |
| `--port` | `OCG_PORT` | `8787` | 端口，`0` 为随机端口 |
| `--api-key` | `OCG_API_KEY` | 空 | 客户端需带 `Authorization: Bearer <key>` |
| `--allow-public` | `OCG_ALLOW_PUBLIC=1` | 关 | 非回环地址且无 key 时默认拒绝启动 |
| `--cors` | `OCG_CORS=1` | 关 | 允许浏览器客户端跨域调用 |
| `--base-url` | `OCG_BASE_URL` | `https://opencode.ai/inference/v1` | 上游 OpenAI 兼容基址 |
| `--upstream-key` | `OCG_UPSTREAM_KEY` | `public` | 上游凭据（未登录客户端的哨兵值） |
| `--timeout-ms` | `OCG_TIMEOUT_MS` | `600000` | 单请求总超时 |
| `--min-output-tokens` | `OCG_MIN_OUTPUT_TOKENS` | `32000` | 小预算抬升下限 |
| `--user-agent` | `OCG_USER_AGENT` | `opencode/latest/2.2.0/cli` | 协议 UA |
| `--client` | `OCG_CLIENT` | `cli` | `x-opencode-client` |
| `--project` | `OCG_PROJECT` | 自动 | `x-opencode-project`；空则按目录推导，失败用 `global` |
| `--project-dir` | `OCG_PROJECT_DIR` | 当前目录 | 推导项目 id 与 `<env>` 的目录 |
| `--header` | `OCG_EXTRA_HEADERS` | 无 | 附加上游头，`k=v`，可重复/逗号分隔 |
| `--[no-]tracing` | — | 开 | 发送 `b3`/`traceparent` |
| `--[no-]tool-strict` | — | 开 | 工具声明带 `strict:false` |
| `--tool-mode` | `OCG_TOOL_MODE` | `auto` | `full` / `lean` / `auto` |
| `--[no-]bun-transport` | — | 开 | 使用 `wreq-js` 传输 |
| `--refresh-ms` | `OCG_REFRESH_MS` | `300000` | 模型目录刷新间隔，`0` 关闭 |
| `--extra-models` | `OCG_EXTRA_MODELS` | 无 | 追加模型 id，逗号分隔 |
| `--include-deprecated` | `OCG_INCLUDE_DEPRECATED=1` | 关 | 提供已标记 deprecated 的模型 |
| `--proxy` | `OCG_PROXIES` | 无 | 出口列表，按顺序尝试；可含 `direct` |
| `--proxy-cooldown-ms` | `OCG_PROXY_COOLDOWN_MS` | `60000` | 单出口连接失败后的冷却 |
| `--max-image-bytes` | `OCG_MAX_IMAGE_BYTES` | `8000000` | 单请求图片 base64 预算 |
| `--max-request-bytes` | `OCG_MAX_REQUEST_BYTES` | `67108864` | 客户端请求体上限 |
| `--data-dir` | `OCG_DATA_DIR` | `./.ocg` | 目录缓存与日志根目录 |
| `--log-dir` | `OCG_LOG_DIR` | `<data-dir>/logs` | 日志目录 |
| `--log-level` | `OCG_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `off` |
| `--dump-requests` | `OCG_DUMP_REQUESTS` | 无 | 诊断：把每条上游请求体写入该 JSONL 文件（含提示词，勿长期开启） |

示例：

```bash
node lib/cli.js --port 8790 --api-key sk-local \
  --proxy http://127.0.0.1:7890 --proxy socks5h://127.0.0.1:1080
```

## 出口轮换

`--proxy` 按列表顺序尝试，连接失败会短暂冷却该出口并换下一个；`429` 属于请求级拒绝，不会触发换出口（换 IP 也不会解除 `FreeUsageLimitError`）。

支持 HTTP(S)、SOCKS4/4a、SOCKS5/5h。代理密码以明文保存在命令行/环境变量里，注意不要泄露。

## 日志

默认写到 `<data-dir>/logs/opencode-gateway.log`，512 KiB 轮转、保留 5 份、7 天。日志只记录元数据（模型、消息数、工具数、会话 id、请求 id、状态码、耗时），不写对话内容，也不写图片字节。

## 已知限制

- **非官方项目**，与 OpenCode、DeepSeek 无隶属关系；上游协议、免费模型和额度都可能变化。
- 免费通道按**出口公网 IP** 限额，同一 IP 用得过多会被拒；共用一个公网 IP 的用户也会互相影响。
- `429 FreeUsageLimitError` 无法区分「配额耗尽」和「客户端指纹/形状不合规」。看到它时先确认 `transport=bun/wreq`，再确认工具声明与 `<env>` 是否被改写。
- **没有 Code Mode**：网关不能替客户端执行代码，只能直接声明调用方的工具；但会通过「保留名重命名 + 固定锚点」规避上游对官方工具的参数指纹。
- 只支持 `n=1`、Chat Completions；`/v1/completions` 只是别名，仍按 chat 处理。
- 不保存会话、不做上下文精简、不重试生成；中途断流时会给客户端一个 SSE 错误事件后结束，重试交给客户端。
- 默认只监听回环地址、默认关闭 CORS。若要用 `--allow-public` 暴露到局域网，请务必配 `--api-key`。
- 插件模式需要容器内 Node 20+；改监听端口后必须同步修改提供商 Base URL（宿主不提供运行时改地址的接口）。
- 插件模式依赖宿主「准备依赖」安装 `wreq-js`；没装时 `transport=fetch`，免费通道大概率被 `429`。

## 目录结构

```text
src/
  cli.ts                 参数解析、装配、生命周期
  config.ts              配置模型与默认值
  server.ts              HTTP 路由、鉴权、流式/非流式输出
  gateway/
    request.ts           OpenAI 请求 -> 上游 wire 请求
    relay.ts             上游 SSE -> 统一事件
    response.ts          聚合与 OpenAI 响应体
    session.ts           会话 id / 环境基线
    errors.ts            错误映射
    types.ts             OpenAI 形状
  upstream/              从 dsh-opencode-bridge 复用的模块（MIT）
    opencode-protocol.ts 会话 id、请求头、工具声明、<env>
    bun-transport.ts     wreq-js TLS 传输
    proxy-pool.ts        出口池
    catalog.ts           模型目录（V2 registry + 快照 + 磁盘缓存）
    logger.ts            轮转日志
    …
  plugin/                AiCode 插件运行时
    index.ts             handler 注册、启动钩子
    gateway.ts           网关子进程守护、模型与密钥同步
    settings.ts          插件设置（自启、代理、日志级别）
    env.ts               路径与常量
    state.ts             运行态
  pages/                 侧栏页面，构建时复制到 dist/pages
tests/
  gateway.test.mjs       假上游端到端测试
build.mjs                插件构建（esbuild）
plugin.json              AiCode 插件清单
schemas/                 工具参数 schema
```

## 许可与致谢

MIT。协议逻辑、TLS 指纹与模型目录代码来自 [`Vikrant-Aleph/dsh-opencode-bridge`](https://github.com/Vikrant-Aleph/dsh-opencode-bridge)（MIT），保留原版权声明。仅做形态改造：从 DSH 插件改成独立本地网关。
