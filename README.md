# LMS Console

**A headless-first web console for LM Studio** — deploy with the **LMS CLI** (`llmster` daemon) or the desktop client, and get a **desktop-app-like experience** in your browser: browse models, download with resume/cancel, chat, monitor GPUs and logs.

**面向无头部署的 LM Studio Web 控制台** —— 基于 **LMS CLI（`llmster` 守护进程）或 LM Studio 桌面客户端**，在浏览器中提供**与桌面端应用类似的完整体验**：模型管理 / 下载（断点续传+取消）/ 聊天测试 / GPU 监控 / 日志监听。

![docker](https://img.shields.io/badge/docker-ready-2496ED) ![python](https://img.shields.io/badge/python-3.11+-3776AB) ![fastapi](https://img.shields.io/badge/fastapi-green)

---

# 📖 中文说明

## ✨ 功能特性

- **模型库** — 浏览本机模型（类型/量化/大小/架构/能力/加载状态），搜索/筛选/排序，详情抽屉含加载配置与内存预估
- **加载配置** — 等效 LM Studio 桌面端：上下文长度（4K~128K + **MAX** 一键最大）、GPU 卸载档位、主 GPU / 禁用 GPU / 拆分策略、KV Cache 量化（q8_0/f16/q4_0/f32）、Flash Attention、MoE 专家数、批大小，**内存/显存实时预估**，支持记住配置
- **下载模型** — HF 模型搜索（SDK 通道）、量化变体选择、直接下载（ID 或 URL）、实时进度（进度条/速度/百分比）、**断点续传**（timeout 停止后一键继续）、**取消下载**、**空文件夹清理**
- **聊天测试** — SSE 流式输出、Markdown 渲染（代码块/表格/列表 + 一键复制）、思考过程折叠、tok/s·TTFT 实时统计、本地会话管理（新建/删除/切换）
- **GPU 监控** — 通过 nvidia-smi 实时查看每张显卡的利用率/显存/温度/功耗/SM 频率（独立页面 + 侧边栏 mini 面板）
- **日志监听** — 直接读取 LM Studio 原生日志（server-logs）：推理速度（tokens/s）、报错信息，支持级别/关键词过滤与 SSE 实时流
- **模型删除** — 安全删除本地模型文件（含路径越界防护）

## 📸 界面截图

| 模型库 | 下载模型 | 聊天测试 |
|---|---|---|
| ![models](docs/screenshots/01-models.jpg) | ![download](docs/screenshots/02-download.jpg) | ![chat](docs/screenshots/03-chat.jpg) |

| GPU 监控 | 日志监听 |
|---|---|
| ![gpu](docs/screenshots/04-gpu.jpg) | ![logs](docs/screenshots/05-logs.jpg) |

## 🏗️ 架构

```
Browser ──> LMS Console (FastAPI :8080) ──> LMS Engine (:1234, llmster daemon / LM Studio client)
                  │  ├─ REST API (模型/加载/下载/聊天)
                  │  └─ SDK 通道 (HF 搜索 / GPU 参数加载 / KV 量化 / 断点续传)
                  └─ 直接读取原生日志文件 (server-logs)
```

## 🚀 快速开始

### 环境要求

- **LMS CLI（`llmster` 守护进程）或 LM Studio 桌面客户端**已安装并运行，本地 API 服务已开启（默认 `http://127.0.0.1:1234`）：

  ```bash
  # llmster 无头守护进程（推荐，本项目主打场景）
  lms daemon up && lms server start
  # 或使用 LM Studio 桌面客户端：开发者页开启本地服务器
  ```

- Docker + Docker Compose

### Docker 方式（推荐）

```bash
git clone https://github.com/spectator1141/lms-console.git
cd lms-console

# 配置环境（按你的实际路径修改）
export MODELS_ROOT=/path/to/your/lmstudio/models   # LM Studio 模型根目录
export LMS_LOGS_ROOT=~/.lmstudio/server-logs       # LM Studio 原生日志目录

docker compose up -d --build
```

打开 **http://localhost:8080**

> 容器通过 `host.docker.internal` 访问宿主机的 LM Studio（compose 已配置）。
> 如 LM Studio 端口不同，修改 `LMS_URL` 环境变量。

### 本地运行（无 Docker）

```bash
pip install -r requirements.txt
LMS_URL=http://127.0.0.1:1234 uvicorn app.main:app --host 0.0.0.0 --port 8080
```

## ⚙️ 配置项

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `LMS_URL` | `http://127.0.0.1:1234` | LM Studio API 地址 |
| `LMS_API_KEY` | 空 | LM Studio API Key（如开启认证）|
| `LMS_TIMEOUT` | `600` | 请求超时（秒）|
| `LMS_MODELS_DIR` | `/models-root/LMS,/models-root/Model/LMS` | 模型根目录（删除/扫描）|
| `LMS_LOGS_DIR` | `/lm-logs` | LM Studio 原生日志目录 |

## 🖥️ GPU 监控（可选）

GPU 面板在容器内调用 `nvidia-smi`。需要挂载二进制、NVML 库和 GPU 设备（见 `docker-compose.yml` 中注释部分）。未配置时面板显示"无 GPU"，其余功能不受影响。

## 🔌 API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 服务与 LM Studio 连通性 |
| GET | `/api/models` | 模型列表（含加载状态/量化/上下文）|
| POST | `/api/models/load` | 加载模型（完整参数含 GPU 选择）|
| POST | `/api/models/unload` | 卸载模型 |
| POST | `/api/models/download` | 下载模型 |
| POST | `/api/models/delete` | 删除本地模型文件（安全、路径防护）|
| POST | `/api/downloads/resume` | 断点续传（SDK 精确匹配）|
| POST | `/api/downloads/cancel` | 取消下载（删除 `.part` 文件）|
| POST | `/api/cleanup/empty-dirs` | 清理空文件夹 |
| GET | `/api/search` | HF 模型搜索（SDK）|
| GET | `/api/gpu` | nvidia-smi GPU 数据 |
| GET | `/api/lms-logs` / `/api/lms-logs/stream` | LM Studio 原生日志（查询/SSE）|
| POST | `/api/chat` / `/api/chat/stream` | 聊天（普通 / SSE 流式）|

## 🗺️ 路线图

- [ ] 与 LM Studio 桌面端会话同步
- [ ] 更多 Markdown 扩展（表格增强、mermaid）
- [ ] 多实例模型管理

## 📝 开源协议

MIT — 详见 [LICENSE](LICENSE)。

---

# 📖 English README

## ✨ Features

- **Model Library** — browse local models (type/quant/size/arch/capabilities/load state), search/filter/sort, detail drawer with load config & memory estimate
- **Load Config** — equivalent to LM Studio desktop: context length (4K~128K + **MAX**), GPU offload ratio, primary GPU / disabled GPU / split strategy, KV cache quant (q8_0/f16/q4_0/f32), Flash Attention, MoE expert count, batch size, with **live VRAM/RAM estimate** and saved presets
- **Download** — HF search (SDK channel), quant variant picker, direct download (ID or URL), live progress (bar/speed/percent), **breakpoint resume** after timeouts, **cancel**, **empty-folder cleanup**
- **Chat** — SSE streaming, Markdown rendering (code/table/list + copy), collapsible thinking blocks, live tok/s & TTFT stats, local sessions (create/delete/switch)
- **GPU Monitor** — real-time per-GPU utilization/VRAM/temp/power/SM clock via nvidia-smi (dedicated page + sidebar mini panel)
- **Log Listener** — read LM Studio native logs (server-logs): tokens/s lines, errors; level/keyword filter + SSE live stream
- **Model Delete** — safe local file removal with path traversal guards

## 📸 Screenshots

| Models | Download | Chat |
|---|---|---|
| ![models](docs/screenshots/01-models.jpg) | ![download](docs/screenshots/02-download.jpg) | ![chat](docs/screenshots/03-chat.jpg) |

| GPU | Logs |
|---|---|
| ![gpu](docs/screenshots/04-gpu.jpg) | ![logs](docs/screenshots/05-logs.jpg) |

## 🏗️ Architecture

```
Browser ──> LMS Console (FastAPI :8080) ──> LMS Engine (:1234, llmster daemon / LM Studio client)
                  │  ├─ REST API (models/load/download/chat)
                  │  └─ SDK channel (HF search / GPU load params / KV quant / resume)
                  └─ native log files (server-logs)
```

## 🚀 Quick Start

### Prerequisites

- **LMS CLI (`llmster` daemon) or the LM Studio desktop client** installed & running, with the local API server on (default `http://127.0.0.1:1234`):

  ```bash
  # headless daemon (the primary use case for this project)
  lms daemon up && lms server start
  # or use the desktop client: enable the local server in the Developer tab
  ```

- Docker + Docker Compose

### Docker (recommended)

```bash
git clone https://github.com/spectator1141/lms-console.git
cd lms-console

export MODELS_ROOT=/path/to/your/lmstudio/models   # LM Studio model root
export LMS_LOGS_ROOT=~/.lmstudio/server-logs       # LM Studio native logs

docker compose up -d --build
```

Open **http://localhost:8080**

> The container reaches the host's LM Studio via `host.docker.internal` (preconfigured).
> Change `LMS_URL` if LM Studio listens on another port.

### Run locally (no Docker)

```bash
pip install -r requirements.txt
LMS_URL=http://127.0.0.1:1234 uvicorn app.main:app --host 0.0.0.0 --port 8080
```

## ⚙️ Configuration

| Env | Default | Description |
|---|---|---|
| `LMS_URL` | `http://127.0.0.1:1234` | LM Studio API address |
| `LMS_API_KEY` | empty | LM Studio API key if enabled |
| `LMS_TIMEOUT` | `600` | Request timeout (s) |
| `LMS_MODELS_DIR` | `/models-root/LMS,/models-root/Model/LMS` | Model roots (delete/scan) |
| `LMS_LOGS_DIR` | `/lm-logs` | LM Studio native log dir |

## 🖥️ GPU monitoring (optional)

The GPU panel calls `nvidia-smi` inside the container. Mount the binary, NVML lib and GPU devices (see commented sections in `docker-compose.yml`). Without them the panel shows "no GPU" but everything else keeps working.

## 🔌 API

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Service & LMS connectivity |
| GET | `/api/models` | List models (loaded state/quant/ctx) |
| POST | `/api/models/load` | Load model (full params incl. GPU selection) |
| POST | `/api/models/unload` | Unload model |
| POST | `/api/models/download` | Download model |
| POST | `/api/models/delete` | Delete local files (safe, path-guarded) |
| POST | `/api/downloads/resume` | Resume interrupted download (SDK exact match) |
| POST | `/api/downloads/cancel` | Cancel download (remove `.part` file) |
| POST | `/api/cleanup/empty-dirs` | Remove empty model folders |
| GET | `/api/search` | HF model search (SDK) |
| GET | `/api/gpu` | nvidia-smi GPU stats |
| GET | `/api/lms-logs` / `/api/lms-logs/stream` | Native LM Studio logs (query/SSE) |
| POST | `/api/chat` / `/api/chat/stream` | Chat (plain / SSE streaming) |

## 🗺️ Roadmap

- [ ] Conversation sync with LM Studio desktop
- [ ] More Markdown extensions (tables, mermaid)
- [ ] Multi-instance model management

## 📝 License

MIT — see [LICENSE](LICENSE).
