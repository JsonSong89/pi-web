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

    subgraph HostA["主机 A：win-dev (Windows / NAT 后)"]
        RelayA["pi-relay --spawn"]
        RoleA1["子 Agent: pi-web-expert<br/>cwd: D:\\code\\pi-web"]
        RoleA2["子 Agent: ops-helper<br/>cwd: D:\\work\\ops-scripts"]
    end

    subgraph HostB["主机 B：gpu-4090 (Linux 内网)"]
        RelayB["pi-relay --spawn"]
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

**仅作中继 Hub（不注册 VPS 本机）：**

```bash
set -a && source ~/.pi-hub/hub.env && set +a
node bin/pi-hub.js --host 0.0.0.0 --port 30140
```

**同时将 VPS 自身注册为一个可管理节点（如 `vps-hub`）：**

```bash
set -a && source ~/.pi-hub/hub.env && set +a
node bin/pi-hub.js --host 0.0.0.0 --port 30140 --register-self vps-hub
```

> 使用 `--register-self` 时，VPS 自身也会通过同一套回环中继隧道接入 Hub，并且自动获得调用其他暴露子 Agent 的 `RemoteAgent` 工具；同时你也可以按文件夹将 VPS 上的项目暴露为子 Agent。

### 3. 使用 PM2 常驻运行

```bash
cat > ~/.pi-hub/start-hub.sh << 'EOF'
#!/usr/bin/env bash
set -euo pipefail
set -a
source ~/.pi-hub/hub.env
set +a
cd /work/code/pi-web
exec node bin/pi-hub.js --host 0.0.0.0 --port 30140 --register-self vps-hub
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

## 二、接入远端 Pi 节点（`pi-relay`）

### 1. 在 Hub 注册节点获取 Token

1. 浏览器访问 `https://hub.example.com` 登录；
2. 点击引导页的 **「+ 接入新节点」**（或左上角切换器 → **「+ 管理 / 接入节点…」**）；
3. 输入节点 ID（如 `win-dev`、`mac-mini`、`gpu-4090`），点击 **「新增节点」**；
4. 复制一次性展示的接入命令（Token 仅以 SHA-256 哈希保存于 Hub，不会再次明文显示）。

### 2. 在远端机器启动中继客户端

#### 方式 A：`--spawn` 一键托管本机 `pi-web`（推荐）

自动在本机回环地址 `127.0.0.1` 的随机端口拉起 `pi-web`（无需开放任何端口），并自动注入 `PI_HUB_URL`、`PI_HUB_AGENT_ID`、`PI_HUB_AGENT_TOKEN` 环境变量，使该节点上的所有会话自动获得 `RemoteAgent` 跨节点委派工具。

**Linux / macOS：**
```bash
cd /path/to/pi-web
node bin/pi-relay.js \
  --hub wss://hub.example.com \
  --name gpu-4090 \
  --token "pihub_xxxxxxxxxxxxxxxx" \
  --spawn
```

**Windows (PowerShell)：**
```powershell
Set-Location "D:\code\pi-web"
node bin/pi-relay.js `
  --hub wss://hub.example.com `
  --name win-dev `
  --token "pihub_xxxxxxxxxxxxxxxx" `
  --spawn
```

#### 方式 B：`--target` 挂载已有本地 `pi-web`

如果本机已经跑着 `pi-web`（例如 `http://127.0.0.1:30141`）：

```bash
node bin/pi-relay.js \
  --hub wss://hub.example.com \
  --name mac-mini \
  --token "pihub_xxxxxxxxxxxxxxxx" \
  --target http://127.0.0.1:30141
```

> 使用 `--target` 模式时，如需让该节点的会话也能调用其他暴露子 Agent，在启动本地 `pi-web` 前手动设置环境变量 `PI_HUB_URL`、`PI_HUB_AGENT_ID`、`PI_HUB_AGENT_TOKEN` 即可。

#### 环境变量等价写法

```bash
export PI_HUB_URL="wss://hub.example.com"
export PI_HUB_AGENT_ID="gpu-4090"
export PI_HUB_AGENT_TOKEN="pihub_xxxxxxxxxxxxxxxx"
node bin/pi-relay.js --spawn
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
3. 点击 **「确认暴露」** 后立即生效，**所有已接入节点无需 `/reload`**，下一轮对话即自动感知到该子 Agent。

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

通过 `pi-relay --spawn` 或 `pi-hub --register-self` 启动的节点会自动注册 `pi-hub-remote-agents` 扩展，向模型提供 5 个工具：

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

## 五、常见问题排查

- **新建子 Agent 时“浏览远端目录”按钮置灰**：说明所选主机节点当前为离线状态；仍可手动输入路径，待主机上线后即可校验和调用。
- **调用子 Agent 报错 `Host refused session creation`**：检查目标主机上该 `cwd` 路径是否存在，或点击编辑表单中的 **「校验目录」** 确认。
- **远端 `pi-web` 提示未信任项目目录**：首次在某个项目文件夹运行带项目级 `.pi/` 扩展或 MCP 的任务前，可在 Hub 左上角切换到该主机并在界面中完成一次项目信任授权。
- **公网反代下隧道频繁断开**：检查 Nginx 是否正确配置了 `proxy_http_version 1.1`、`Upgrade`/`Connection` 头以及足够长的 `proxy_read_timeout`（建议 `>= 3600s`），参考 [`examples/nginx-hub.conf`](./examples/nginx-hub.conf)。
