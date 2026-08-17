# LMS Console

A lightweight **web management panel for LM Studio** — manage models, download, chat, monitor GPUs and logs, all from your browser. Works with LM Studio desktop or headless (`llmster`) deployments.

![docker](https://img.shields.io/badge/docker-ready-2496ED) ![python](https://img.shields.io/badge/python-3.11+-3776AB) ![fastapi](https://img.shields.io/badge/fastapi-green)

## 📸 Screenshots

| 模型库 | 下载模型 | 聊天测试 |
|---|---|---|
| ![models](docs/screenshots/01-models.jpg) | ![download](docs/screenshots/02-download.jpg) | ![chat](docs/screenshots/03-chat.jpg) |

| GPU 监控 | 日志监听 |
|---|---|
| ![gpu](docs/screenshots/04-gpu.jpg) | ![logs](docs/screenshots/05-logs.jpg) |

## ✨ Features

- **模型库** — 浏览本机模型（类型/量化/大小/架构/能力/加载状态），搜索/筛选/排序
- **加载配置** — 等效 LM Studio 桌面端：上下文长度（4K~128K + MAX）、GPU 卸载档位、主 GPU / 禁用 GPU / 拆分策略、KV Cache 量化（q8_0/f16/q4_0/f32）、Flash Attention、MoE 专家数、批大小，**内存/显存实时预估**
- **下载模型** — HF 模型搜索（SDK 通道）、量化变体选择、直接下载（ID 或 URL）、实时进度（进度条/速度/百分比）、**断点续传**（timeout 停止后一键继续）、**取消下载**、**空文件夹清理**
- **聊天测试** — SSE 流式输出、Markdown 渲染（代码块/表格/列表 + 一键复制）、思考过程折叠、tok/s·TTFT 实时统计、本地会话管理（新建/删除/切换）
- **GPU 监控** — 通过 nvidia-smi 实时查看每张显卡的利用率/显存/温度/功耗/SM 频率
- **日志监听** — 直接读取 LM Studio 原生日志（server-logs）：推理速度（tokens/s）、报错信息，支持级别/关键词过滤与实时流
- **模型删除** — 安全删除本地模型文件（含路径越界防护）

## 🏗️ Architecture

```
Browser ──> LMS Console (FastAPI :8080) ──> LM Studio API (:1234)
                  │  ├─ REST API (模型/加载/下载/聊天)
                  │  └─ SDK 通道 (HF 搜索 / GPU 参数加载 / KV 量化)
                  └─ 直接读取原生日志文件 (server-logs)
```

## 🚀 Quick Start

### Prerequisites

- LM Studio installed and running (developer server enabled, default `http://127.0.0.1:1234`)
- Docker + Docker Compose

### Docker (recommended)

```bash
git clone https://github.com/<your-name>/lms-console.git
cd lms-console

# 配置环境（按你的实际路径修改）
export MODELS_ROOT=/path/to/your/lmstudio/models   # LM Studio 模型根目录
export LMS_LOGS_ROOT=~/.lmstudio/server-logs       # LM Studio 原生日志目录

docker compose up -d --build
```

Open **http://localhost:8080**

> The container reaches the host's LM Studio via `host.docker.internal` (configured in compose).
> If LM Studio listens elsewhere, change `LMS_URL`.

### Local run (no Docker)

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
| `LMS_MODELS_DIR` | `/models-root/LMS,/models-root/Model/LMS` | Model root candidates (delete/scan) |
| `LMS_LOGS_DIR` | `/lm-logs` | LM Studio native log directory |

## 🖥️ GPU monitoring (optional)

The GPU panel calls `nvidia-smi` inside the container. Mount the binary, NVML lib and devices (see commented sections in `docker-compose.yml`). Without them the panel shows "no GPU" but everything else keeps working.

## 🔌 API

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Service & LMS connectivity |
| GET | `/api/models` | List models (incl. loaded state / quant / ctx) |
| POST | `/api/models/load` | Load model (full params incl. GPU selection) |
| POST | `/api/models/unload` | Unload model |
| POST | `/api/models/download` | Download model |
| POST | `/api/models/delete` | Delete local model files (safe, path-guarded) |
| POST | `/api/downloads/resume` | Resume interrupted download (SDK exact match, breakpoint continue) |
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
