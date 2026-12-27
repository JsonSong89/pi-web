#!/usr/bin/env bash
# Pi Web Hub 节点注册、远端目录感知与子 Agent 暴露 API 示例
# 用法：
#   HUB_URL=https://pi-hub.example.com HUB_PASS=your-password bash docs/multi-agent/examples/subagent-api.sh

set -euo pipefail

HUB_URL="${HUB_URL:-http://127.0.0.1:30140}"
HUB_PASS="${HUB_PASS:?请设置 HUB_PASS（即 PI_WEB_PASSWORD）}"

auth_curl() {
  curl -fsS -u "pi:${HUB_PASS}" "$@"
}

echo "=== 1. 查看当前所有接入节点与已暴露子 Agent ==="
auth_curl "${HUB_URL}/_hub/api/agents" | jq .

echo "=== 2. 注册一个新主机节点（一次性返回接入 Token） ==="
# auth_curl -X POST "${HUB_URL}/_hub/api/agents" \
#   -H "Content-Type: application/json" \
#   -d '{"id":"gpu-4090","displayName":"RTX 4090 节点","description":"CUDA 压测与训练机"}' | jq .

echo "=== 3. 实时感知在线主机（以 win-local 为例）的已有项目目录 ==="
auth_curl "${HUB_URL}/_hub/api/agents/win-local/projects" | jq '.projects[:5]'

echo "=== 4. 实时浏览在线主机的目录树 ==="
auth_curl "${HUB_URL}/_hub/api/agents/ali-s/browse-dirs?path=%2Fwork%2Fcode" | jq .

echo "=== 5. 校验远端项目目录并探测其中的项目级技能 ==="
auth_curl -X POST "${HUB_URL}/_hub/api/agents/ali-s/inspect-cwd" \
  -H "Content-Type: application/json" \
  -d '{"cwd":"/work/code/pi-web"}' | jq .

echo "=== 6. 在主机上按项目文件夹暴露一个命名子 Agent（带角色预设 Prompt） ==="
auth_curl -X POST "${HUB_URL}/_hub/api/subagents" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "nginx-ops",
    "displayName": "Nginx 运维专家",
    "agentId": "ali-s",
    "cwd": "/etc/nginx",
    "description": "只读排查 Nginx 反代与域名配置",
    "presetPrompt": "你是 Nginx 运维排查专家。先读取 /etc/nginx/conf.d 下对应配置，给出清晰诊断结论与文件行号。",
    "toolPreset": "read-only",
    "maxConcurrent": 2,
    "maxTimeoutSec": 600,
    "enabled": true
  }' | jq .

echo "=== 7. 在同一台主机上再暴露第二个不同文件夹/角色的子 Agent ==="
auth_curl -X POST "${HUB_URL}/_hub/api/subagents" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "docker-ops",
    "displayName": "Docker 服务管理",
    "agentId": "ali-s",
    "cwd": "/work/dc",
    "description": "排查并管理 /work/dc 下的 Docker Compose 容器",
    "presetPrompt": "你是 Docker 运维助手，先检查容器状态和最近日志，再给出操作建议。",
    "toolPreset": "default",
    "maxConcurrent": 1,
    "maxTimeoutSec": 1200,
    "enabled": true
  }' | jq .

echo "=== 8. 停用 / 更新 / 删除暴露的子 Agent ==="
# auth_curl -X PATCH "${HUB_URL}/_hub/api/subagents/nginx-ops" \
#   -H "Content-Type: application/json" \
#   -d '{"enabled":false}' | jq .
# auth_curl -X DELETE "${HUB_URL}/_hub/api/subagents/nginx-ops" | jq .
