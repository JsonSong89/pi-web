# Pi Web 多 Agent Hub 与子 Agent 暴露配置指南

本指南介绍如何部署 **Pi Web Hub**（统一 Web 入口 + 反向隧道中继），接入任意网络环境（含 NAT / 内网）下的多台 Pi 主机节点，并按**项目文件夹维度**在一台主机上暴露多个带独立角色定义和预设 Prompt 的子 Agent，供所有已接入的 Pi Agent 互相委派协作。

> 所有配置文件示例均位于 [`docs/multi-agent/examples/`](./examples/)。

---

## 架构总览

```mermaid
flowchart LR
    Browser["浏览器（单一地址）<br/>左上角切换主机节点"]

    subgraph VPS["公网 VPS：Pi Web Hub"]
        Nginx["Nginx / Caddy (HTTPS + WSS)"]
        Hub["pi-hub (0.0.0.0:30140)<br/>Web UI + 隧道网关 + 子 Agent 编排"]
    end

    subgraph HostA["主机 A：win-dev (Windows / 已有 pi-web)"]
        RelayA["pi-relay --target http://127.0.0.1:30141"]
        RoleA1["子 Agent: pi-web-expert<br/>cwd: D:\\code\\pi-web"]
        RoleA2["子 Agent: ops-helper<br/>cwd: D:\\work\\ops-scripts"]
    end

    subgraph HostB["主机 B：gpu-4090 (Linux 内网 / Host 模式)"]
        RelayB["pi-web host --hub wss://..."]
        RoleB1["子 Agent: cuda-bench<br/>cwd: /srv/gpu/bench"]
    end

    Browser -->|HTTPS / SSE| Nginx --> Hub
    RelayA ==>|"出站 WSS /_hub/tunnel"| Nginx
    RelayB ==>|"出站 WSS /_hub/tunnel"| Nginx
    RelayA --- RoleA1
    RelayA --- RoleA2
    RelayB --- RoleB1
```

核心设计：
- **节点完全对等**：所有 Pi 主机（包括 VPS 自身）通过同一套注册与 WebSocket 多路复用隧道接入 Hub。
- **单主机暴露 N 个子 Agent**：子 Agent 是独立命名的角色配置，绑定到「主机节点 + 项目文件夹（`cwd`）+ 角色预设 Prompt」，自动加载该目录下的项目级 `.pi/` 插件、技能、MCP 与 `AGENTS.md`。
- **开放调用，无需白名单**：一旦某个子 Agent 处于 `enabled: true` 状态，Hub 上所有已接入的 Pi Agent 均可直接发现并委派任务（内置按子 Agent 名称的防循环与深度上限护栏）。
- **Hub 实时感知远端目录**：配置子 Agent 时，Hub 直接经由隧道浏览远端主机的目录树、列出该主机已有项目文件夹，并校验路径及探测项目内可用技能。

---

## 一、部署公网 VPS Hub

### 1. 构建与准备密码

```bash
git clone https://github.com/<your-account>/pi-web.git /work/code/pi-web
cd /work/code/pi-web
npm ci
npm run build

# 生成高强度 Web 登录密码（公网非回环监听时强制要求 PI_WEB_PASSWORD）
mkdir -p ~/.pi-hub && chmod 700 ~/.pi-hub
printf 'PI_WEB_PASSWORD=%s\n' "$(openssl rand -base64 18 | tr -dc A-Za-z0-9 | head -c 24)" > ~/.pi-hub/hub.env
chmod 600 ~/.pi-hub/hub.env
```

### 2. 启动 Hub 服务

Hub 进程本身只提供 Web UI 与隧道中继网关，不内置或绑定本机 Pi Agent（支持直接用 Docker 部署；如果 VPS 宿主机自身也需要作为节点接入，与其他主机一样在宿主机运行 `pi-web host` 或 `pi-relay` 接入即可，也可以选择不接入）：

```bash
set -a && source ~/.pi-hub/hub.env && set +a
pi-web hub --host 0.0.0.0 --port 30140
# 或直接：node bin/pi-hub.js --host 0.0.0.0 --port 30140
```

### 3. 使用 PM2 常驻运行（或使用 `compose.hub.yaml` Docker 部署）

```bash
cat > ~/.pi-hub/start-hub.sh << 'EOF'
#!/usr/bin/env bash
set -euo pipefail
set -a
source ~/.pi-hub/hub.env
set +a
cd /work/code/pi-web
exec node bin/pi-hub.js --host 0.0.0.0 --port 30140
EOF
chmod 700 ~/.pi-hub/start-hub.sh

pm2 start ~/.pi-hub/start-hub.sh --name pi-hub --interpreter bash
pm2 save
```

### 4. 配置 HTTPS + WSS 反向代理（推荐）

公网暴露强烈建议在 `pi-hub` 前面挂 Nginx 或 Caddy 终止 TLS。完整 Nginx 示例见 [`examples/nginx-hub.conf`](./examples/nginx-hub.conf)，关键点：
- `/_hub/tunnel` 开启 `Upgrade` / `Connection "upgrade"` 与长超时；
- `/api/` 与 `/_hub/api/` 关闭 `proxy_buffering off` 保证 SSE 实时推送；
- `client_max_body_size 128m` 以兼容 Pi Web 的文件上传上限。

---

## 二、接入远端 Pi 节点（两种产物：Host 模式 / Relay 模式）

发布包拆分为两种定位清晰的产物，按宿主机现状二选一：

1. **`pi-web-full.tgz`（完全体：`pi-web` / `pi-web host` / `pi-web hub`）**：适合**尚未安装 `pi-web` 的服务器**，一条 `pi-web host` 命令自动在 `127.0.0.1` 随机端口拉起本地 `pi-web` 并连上 Hub。
2. **`pi-relay.tgz`（纯中继：~40 KB，0 第三方依赖）**：适合**已经运行了本地 `pi-web` 的机器**（官方原版 `@agegr/pi-web` 亦可），只做轻量 WebSocket 隧道桥接，无需安装第二份 `pi-web`。

### 1. 在 Hub 注册节点获取 Token

1. 浏览器访问 `https://hub.example.com` 登录；
2. 点击引导页的 **「+ 接入新节点」**（或左上角切换器 → **「+ 管理 / 接入节点…」**）；
3. 输入节点 ID（如 `win-dev`、`mac-mini`、`gpu-4090`），点击 **「新增节点」**；
4. 复制一次性展示的 `pi-web host` 或 `pi-relay` 接入命令（Token 仅以 SHA-256 哈希保存于 Hub，不会再次明文显示）。

### 2. 在目标宿主机安装并启动

#### 方式 A：Host 模式（`pi-web host`，适合无本地 `pi-web` 的服务器）

自动在本机回环地址 `127.0.0.1` 的随机端口拉起 `pi-web`（无需开放任何端口），并自动注入 `PI_HUB_URL`、`PI_HUB_AGENT_ID`、`PI_HUB_AGENT_TOKEN` 环境变量，使该节点上的所有会话自动获得 `RemoteAgent` 跨节点委派工具。

```bash
# 安装预构建完全体（免本地编译）
npm i -g --omit=dev https://github.com/JsonSong89/pi-web/releases/download/pi-hub-latest/pi-web-full.tgz

# 启动 Host 模式接入 Hub
pi-web host \
  --hub wss://hub.example.com \
  --name gpu-4090 \
  --token "pihub_xxxxxxxxxxxxxxxx"
```

#### 方式 B：Relay 模式（`pi-relay`，适合本机已有 `pi-web` 的机器，~40 KB 零依赖）

如果本机已经跑着 `pi-web`（例如 `http://127.0.0.1:30141` 或 `http://10.10.10.10:30141`）：

```bash
# 安装极轻量零依赖中继客户端（~40 KB，0 依赖）
npm i -g https://github.com/JsonSong89/pi-web/releases/download/pi-hub-latest/pi-relay.tgz

# 桥接已有本地 pi-web 到 Hub
pi-relay \
  --hub wss://hub.example.com \
  --name win-dev \
  --token "pihub_xxxxxxxxxxxxxxxx" \
  --target http://127.0.0.1:30141
```

> 使用纯 `pi-relay` 桥接**官方原版 `@agegr/pi-web`** 时：远程管理及被作为子 Agent 调用开箱即用；如需让该节点也能主动调用其他暴露子 Agent，执行一次 `pi-relay install-extension`（将 `pi-hub-remote-agents.ts` 安装到 `~/.pi/agent/extensions/`）即可。`pi-relay` 启动时会把连接信息写入 `~/.pi-hub/relay.json`（权限 600），扩展会自动读取该文件，无需再给本地 `pi-web` 手动注入 `PI_HUB_*` 环境变量；首次安装扩展后需重载已有会话或新开会话。Fork 版 `pi-web` 内置了该扩展加载逻辑，`/reload` 或新会话会自动生效。

#### 环境变量等价写法

```bash
export PI_HUB_URL="wss://hub.example.com"
export PI_HUB_AGENT_ID="gpu-4090"
export PI_HUB_AGENT_TOKEN="pihub_xxxxxxxxxxxxxxxx"
pi-web host
# 或 Relay 模式：
# export PI_RELAY_TARGET="http://127.0.0.1:30141"
# pi-relay
```

---

## 三、按项目文件夹暴露多个子 Agent

### 1. 通过 Web 界面配置（支持实时浏览远端目录）

1. 打开左上角 Agent 切换器 → 点击 **「✦ 暴露子 Agent…」**；
2. 点击 **「+ 暴露子 Agent」**，填写：
   - **子 Agent 名称**：全 Hub 唯一的英文 slug，例如 `pi-web-expert`、`nginx-ops`、`cuda-bench`；
   - **显示名称**：便于阅读的角色名，例如 `Pi Web 架构专家`；
   - **所属主机节点**：选择运行该角色的主机（同一台主机可以创建任意多个子 Agent）；
   - **项目文件夹路径（`cwd`）**：
     - 主机在线时，下方会自动显示 **「该主机已有项目」** 快捷标签，点击即可填入；
     - 也可点击 **「浏览远端目录」**，实时浏览目标机器的 Linux 目录或 Windows 盘符与子文件夹；
     - 点击 **「校验目录」** 会实时验证路径是否存在，并展示该目录下探测到的项目级技能（Skills）；
   - **用途说明（`description`）**：简洁描述该子 Agent 擅长什么，其他 Agent 的 LLM 会据此决定何时委派；
   - **角色定义 / 预设 Prompt（`presetPrompt`）**：每次被新任务调用时自动注入到对话开头的角色约束与预设话术（`resume` 继续同一会话时不会重复注入）；
   - **工具权限**：`默认（加载该项目完整工具与扩展）` 或 `只读（read, grep, find, ls）`；
   - **默认模型（可选）**：格式 `provider/modelId`，留空则使用目标主机的默认模型；
   - **并发上限 / 超时上限**：限制该子 Agent 的并发任务数与单次最大执行时间。
3. 点击 **「确认暴露」** 后立即生效：已加载 `RemoteAgent` 扩展的节点，**下一轮对话自动感知**该子 Agent（无需 `/reload`）；如果节点是首次接入或此前没有扩展，需重启本地 `pi-web`/`pi-relay`，并新开会话或 `/reload` 一次。

### 2. 配置文件结构参考（`~/.pi-hub/agents.json`）

Hub 将主机节点与暴露的子 Agent 持久化保存在 `~/.pi-hub/agents.json`（可通过 `--config` 或 `PI_HUB_CONFIG` 自定义路径）。完整多主机、多角色配置示例见 [`examples/agents.example.json`](./examples/agents.example.json)。

子 Agent 条目核心字段说明：

| 字段 | 必填 | 说明 |
| :--- | :---: | :--- |
| `name` | 是 | 唯一标识（小写字母、数字、`-`、`_`，1–48 字符），供 `RemoteAgent` 工具按名称调用 |
| `displayName` | 否 | 展示名称，缺省同 `name` |
| `agentId` | 是 | 所属主机节点 ID（必须已注册在 `agents` 列表中） |
| `cwd` | 是 | 目标主机上的项目目录绝对路径，执行时自动加载该目录的项目级插件、技能、MCP 与 `AGENTS.md` |
| `description` | 否 | 能力简介，注入到其他 Agent 的可用子 Agent 目录中 |
| `presetPrompt` | 否 | 角色设定与预设指令，新委派时自动拼接在任务之前 |
| `toolPreset` | 否 | `"default"`（默认完整工具）、`"read-only"`（仅 `read/grep/find/ls`）或显式工具名数组 |
| `defaultModel` | 否 | 可选覆盖模型，如 `"anthropic/claude-sonnet-4-5"` |
| `thinkingLevel` | 否 | 可选推理等级，如 `"medium"` / `"high"` |
| `maxConcurrent` | 否 | 该子 Agent 的最大并发执行数（默认 `2`，范围 `1–32`） |
| `maxTimeoutSec` | 否 | 单次任务最大超时秒数（默认 `1800`，范围 `10–86400`） |
| `enabled` | 否 | 是否启用暴露（默认 `true`）；启用后对 Hub 上全部节点开放，停用后立即不可调用 |

### 3. 通过 REST API 批量管理

见 [`examples/subagent-api.sh`](./examples/subagent-api.sh)，支持：
- `GET /_hub/api/agents/:id/projects` — 获取主机已有项目列表
- `GET /_hub/api/agents/:id/browse-dirs?path=...` — 浏览主机目录
- `POST /_hub/api/agents/:id/inspect-cwd` — 校验目录并探测项目技能
- `GET / POST /_hub/api/subagents` 与 `PATCH / DELETE /_hub/api/subagents/:name` — 管理暴露子 Agent

---

## 四、在 Agent 中调用已暴露的子 Agent

### 1. `pi-web` 内置自动加载

通过 `pi-web host` 启动的节点会自动注册 `pi-hub-remote-agents` 扩展（纯 `pi-relay` 节点可通过 `pi-relay install-extension` 安装），向模型提供 5 个工具：

- `list_remote_agents`：实时列出 Hub 上所有已启用的暴露子 Agent（含主机在线状态、目录、角色描述）
- `RemoteAgent`：按 `subagent_name` 委派任务，支持前台等待（带流式进度更新）、`run_in_background: true` 后台运行并在完成后自动唤醒父会话、以及 `resume` 续聊同一远端会话
- `get_remote_agent_result`：查询/等待指定 `delegation_id` 的结果
- `steer_remote_agent`：向运行中的远端子 Agent 注入补充指令
- `stop_remote_agent`：中止运行中的远端子 Agent（会话保留，可后续 `resume`）

每次远端委派都会在目标主机的指定 `cwd` 下创建一个真实的 Pi 会话（标题形如 `[nginx-ops ← win-dev] 检查 443 代理配置`），工具返回结果里附带 `/?agent=<host>&session=<id>` 直达链接，可随时在浏览器里切过去实时旁观或手动接管。

### 2. 在独立 `pi` CLI 中同样可用

如果你在终端直接使用 `pi` CLI，也可以直接加载同一个扩展来调用 Hub 上暴露的所有子 Agent：

```bash
export PI_HUB_URL="https://hub.example.com"
export PI_HUB_AGENT_ID="win-dev"
export PI_HUB_AGENT_TOKEN="pihub_xxxxxxxxxxxxxxxx"

pi -e /path/to/pi-web/hub/extensions/pi-hub-remote-agents.ts
```

---

## 五、多访问 Token 与按 Agent 颗粒度授权

除全局超级管理员密码 `PI_WEB_PASSWORD` 外，Hub 支持签发任意多个独立的**访问 Token（`pihub_tok_...`）**，为不同协作者或自动化脚本分配细粒度的 Agent 授权范围：

- **角色区分**：
  - **管理员（`admin`）**：拥有全部 Agent（`*`）及 Hub 管理权限（增删改节点、暴露子 Agent、管理访问 Token）。`PI_WEB_PASSWORD` 始终作为超级管理员。
  - **普通访问（`member`）**：仅可查看和使用被授权的 Agent（可设为 `["*"]` 授权全部，或指定节点列表如 `["ali-m", "win-local"]`），不可访问未授权节点（返回 `403`），也不可修改 Hub 节点、子 Agent 或 Token 配置。
- **管理入口**：管理员登录 Hub 后，打开左上角切换器 → **「+ 管理 / 接入节点…」** → 切到 **「访问 Token」** 标签页，可创建、编辑授权范围、启停、重置与删除（明文仅创建/重置时展示一次，磁盘 `~/.pi-hub/agents.json` 仅保存 SHA-256 哈希）。
- **实时吊销**：停用、删除、重置或修改某个 Token 的授权范围后，已登录的浏览器会话与 SSE 推送会立即生效（被吊销的会话会实时跳转回 `/login`）。
- **登录与 API 调用方式**：
  - **浏览器登录**：在 `/login` 单输入框直接粘贴 `PI_WEB_PASSWORD` 或任意有效的 `pihub_tok_...` 即可。
  - **Bearer 鉴权**：
    ```bash
    # 查看当前 Token 可见的节点
    curl -H "Authorization: Bearer pihub_tok_xxx" https://hub.example.com/_hub/api/agents

    # 访问被授权的指定节点
    curl -H "Authorization: Bearer pihub_tok_xxx" -H "X-Pi-Agent: ali-m" https://hub.example.com/api/home
    ```
  - **Basic Auth**：`curl -u "pi:pihub_tok_xxx" https://hub.example.com/_hub/api/agents`
- **管理 REST API**（需管理员凭据）：`GET / POST /_hub/api/tokens`、`GET / PATCH / DELETE /_hub/api/tokens/:id`、`POST /_hub/api/tokens/:id/rotate`。

---

## 六、常见问题排查

- **配置了子 Agent，但 LLM 不识别**：先确认该节点已加载 `RemoteAgent` 扩展。`pi-web host` 模式自动内置；`pi-relay` + 官方原版 `pi-web` 需执行一次 `pi-relay install-extension`，然后重启 `pi-relay` 并新开会话或 `/reload`。可以让模型调用 `list_remote_agents` 验证当前可见的子 Agent 列表。
- **新建子 Agent 时“浏览远端目录”按钮置灰**：说明所选主机节点当前为离线状态；仍可手动输入路径，待主机上线后即可校验和调用。
- **调用子 Agent 报错 `Host refused session creation`**：检查目标主机上该 `cwd` 路径是否存在，或点击编辑表单中的 **「校验目录」** 确认。
- **远端 `pi-web` 提示未信任项目目录**：首次在某个项目文件夹运行带项目级 `.pi/` 扩展或 MCP 的任务前，可在 Hub 左上角切换到该主机并在界面中完成一次项目信任授权。
- **公网反代下隧道频繁断开**：检查 Nginx 是否正确配置了 `proxy_http_version 1.1`、`Upgrade`/`Connection` 头以及足够长的 `proxy_read_timeout`（建议 `>= 3600s`），参考 [`examples/nginx-hub.conf`](./examples/nginx-hub.conf)。
