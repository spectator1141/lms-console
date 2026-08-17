"""
LMS Console - LM Studio 模型管理 Web 前端后端 (v2)
- REST 代理: 模型查询/加载/卸载/下载/聊天
- SDK 通道: HF 模型搜索、下载选项、GPU卸载/KV量化加载
- SSE 流式聊天
- 内存预估
"""
import asyncio
import json
import logging
import os
import re
import subprocess
import threading
from typing import Any, Optional

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("lms-console")

LMS_URL = os.environ.get("LMS_URL", "http://127.0.0.1:1234").rstrip("/")
LMS_API_KEY = os.environ.get("LMS_API_KEY", "").strip()
TIMEOUT = float(os.environ.get("LMS_TIMEOUT", "600"))

# SDK host: 从 LMS_URL 提取 host:port (LM Studio 1234 端口同时提供 REST 与 SDK 通道)
_sdk_host = LMS_URL.replace("http://", "").replace("https://", "").rstrip("/")
SDK_HOST = os.environ.get("LMS_SDK_HOST", _sdk_host)

app = FastAPI(title="LMS Console", version="2.0.0")


def _headers() -> dict:
    h = {"Content-Type": "application/json"}
    if LMS_API_KEY:
        h["Authorization"] = f"Bearer {LMS_API_KEY}"
    return h


async def _proxy(method: str, path: str, body: Optional[dict] = None, timeout: float = TIMEOUT) -> Any:
    url = f"{LMS_URL}{path}"
    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            r = await client.request(method, url, headers=_headers(), json=body)
    except httpx.ConnectError:
        raise HTTPException(status_code=502, detail=f"无法连接 LM Studio ({LMS_URL})，请确认已启动并开启开发者服务器")
    except httpx.TimeoutException:
        raise HTTPException(status_code=504, detail="请求 LM Studio 超时")
    try:
        data = r.json()
    except Exception:
        data = r.text
    if r.status_code >= 400:
        detail = data.get("error", {}).get("message") if isinstance(data, dict) else str(data)
        raise HTTPException(status_code=502, detail=f"LM Studio 返回 {r.status_code}: {detail or data}")
    return data




# ==================== GPU 监控（nvidia-smi） ====================

_GPU_QUERY = ("--query-gpu=index,name,memory.total,memory.used,memory.free,"
              "utilization.gpu,temperature.gpu,power.draw,power.limit,"
              "clocks.sm,clocks.max.sm,driver_version")
_GPU_HEADERS = ["index", "name", "mem_total", "mem_used", "mem_free",
                "util", "temp", "power", "power_limit", "clk_sm", "clk_max", "driver"]


@app.get("/api/gpu")
async def gpu_status():
    """通过 nvidia-smi 获取各显卡实时占用。"""
    try:
        r = subprocess.run(
            ["nvidia-smi", _GPU_QUERY, "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=8)
        if r.returncode != 0:
            return {"gpus": [], "error": f"nvidia-smi 失败: {r.stderr.strip()[:200]}"}
        gpus = []
        for line in r.stdout.strip().splitlines():
            if not line.strip():
                continue
            parts = [p.strip() for p in line.split(",")]
            if len(parts) != len(_GPU_HEADERS):
                continue
            d = dict(zip(_GPU_HEADERS, parts))
            def num(v):
                try:
                    return float(v) if v not in ("", "N/A", "[N/A]") else None
                except Exception:
                    return None
            gpus.append({
                "index": int(d["index"]) if d["index"].isdigit() else d["index"],
                "name": d["name"],
                "mem_total_mb": num(d["mem_total"]),
                "mem_used_mb": num(d["mem_used"]),
                "mem_free_mb": num(d["mem_free"]),
                "util_pct": num(d["util"]),
                "temp_c": num(d["temp"]),
                "power_w": num(d["power"]),
                "power_limit_w": num(d["power_limit"]),
                "clk_sm_mhz": num(d["clk_sm"]),
                "clk_max_mhz": num(d["clk_max"]),
                "driver": d["driver"],
            })
        return {"gpus": gpus, "error": None}
    except FileNotFoundError:
        return {"gpus": [], "error": "容器内无 nvidia-smi（未挂载）"}
    except Exception as e:
        return {"gpus": [], "error": f"GPU 查询异常: {repr(e)[:150]}"}


# ==================== SDK 通道 ====================

_sdk_lock = threading.Lock()


def _sdk_call_sync(fn, timeout=120, *args, **kwargs):
    """在锁内执行 SDK 调用。每次创建独立客户端、用完即关。锁等待超时 30s。"""
    if not _sdk_lock.acquire(timeout=30):
        raise TimeoutError("SDK 通道繁忙（上次调用未完成）")
    client = None
    try:
        import lmstudio as lms
        client = lms.Client(api_host=SDK_HOST)
        return fn(client, *args, **kwargs)
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
        _sdk_lock.release()


async def _sdk_call(fn, timeout=120, *args, **kwargs):
    """异步包装：线程池执行 + 总超时，超时不会阻塞事件循环。"""
    return await asyncio.wait_for(
        run_in_threadpool(_sdk_call_sync, fn, timeout, *args, **kwargs),
        timeout=timeout + 40,
    )


def _search_models_sync(client, q: str, limit: int) -> list:
    results = client.repository.search_models(q or None, limit=limit, compatibility_types=["gguf"])
    out = []
    for r in results:
        sr = r.search_result
        ident = sr.identifier
        ident_str = getattr(ident, "identifier", str(ident))
        item = {
            "name": sr.name,
            "identifier": ident_str,
            "exact": bool(sr.exact),
            "staff_pick": bool(sr.staff_pick),
        }
        try:
            opts = r.get_download_options()
            item["options"] = []
            for o in opts[:8]:
                info = o.info
                item["options"].append({
                    "name": getattr(info, "name", "") or "",
                    "quant": getattr(info, "quantization", "") or "",
                    "size_bytes": getattr(info, "size_bytes", 0) or 0,
                    "fit": getattr(info, "fit_estimation", "") or "",
                    "recommended": bool(getattr(info, "recommended", False)),
                    "id": getattr(info, "download_identifier", "") or "",
                    "indexed": getattr(info, "indexed_model_identifier", "") or "",
                })
        except Exception:
            item["options"] = []
        out.append(item)
    return out


def _load_with_sdk_sync(client, model_key: str, config: dict) -> dict:
    """通过 SDK 加载模型（支持 GPU 卸载/KV 量化）。"""
    # 先卸载当前实例，释放显存（避免旧模型占显存导致新模型分配失败）
    try:
        for m in client.llm.list_loaded():
            try:
                client.llm.unload(m.identifier)
                logger.info("已卸载旧实例 %s", m.identifier)
            except Exception:
                pass
    except Exception:
        pass
    from lmstudio import LlmLoadModelConfig
    cfg_kwargs = {}
    if config.get("context_length"):
        cfg_kwargs["context_length"] = config["context_length"]
    if config.get("eval_batch_size"):
        cfg_kwargs["eval_batch_size"] = config["eval_batch_size"]
    if config.get("flash_attention") is not None:
        cfg_kwargs["flash_attention"] = config["flash_attention"]
    if config.get("num_experts"):
        cfg_kwargs["num_experts"] = config["num_experts"]
    if config.get("offload_kv_cache_to_gpu") is not None:
        cfg_kwargs["offload_kv_cache_to_gpu"] = config["offload_kv_cache_to_gpu"]
    if config.get("gpu_ratio") is not None or config.get("gpu_main") is not None or config.get("gpu_disabled") is not None or config.get("gpu_split"):
        # 用 GpuSetting 对象传参（dict 传 snake_case 会被 LM Studio 忽略，对象可正确转 camelCase）
        from lmstudio._sdk_models import GpuSetting
        gpu_kwargs = {}
        if config.get("gpu_ratio") is not None:
            gpu_kwargs["ratio"] = config["gpu_ratio"]
        if config.get("gpu_main") is not None:
            gpu_kwargs["main_gpu"] = config["gpu_main"]
        if config.get("gpu_disabled"):
            gpu_kwargs["disabled_gpus"] = config["gpu_disabled"]
        if config.get("gpu_split"):
            gpu_kwargs["split_strategy"] = config["gpu_split"]
        cfg_kwargs["gpu"] = GpuSetting(**gpu_kwargs)
    if config.get("kv_k_quant"):
        cfg_kwargs["llama_k_cache_quantization_type"] = config["kv_k_quant"]
    if config.get("kv_v_quant"):
        cfg_kwargs["llama_v_cache_quantization_type"] = config["kv_v_quant"]
    cfg = LlmLoadModelConfig(**cfg_kwargs) if cfg_kwargs else None
    import time as _t
    t0 = _t.time()
    model = client.llm.load_new_instance(model_key, config=cfg, ttl=None)
    return {"instance_id": getattr(model, "identifier", str(model)),
            "load_time_seconds": round(_t.time() - t0, 1), "status": "loaded", "via": "sdk"}


@app.get("/api/health")
async def health():
    """快速健康检查：greeting 探测成功即视为可达（models 探测在 LM Studio 推理忙时可能慢，不用于判定）。"""
    reachable = False
    sdk_ok = False
    # 主探测：greeting 端点（响应快，稳定）
    try:
        async with httpx.AsyncClient(timeout=6) as client:
            r = await client.get(f"{LMS_URL}/lmstudio-greeting")
            if r.status_code == 200 and r.json().get("lmstudio") is True:
                sdk_ok = True
                reachable = True
    except Exception:
        pass
    # 兜底：greeting 失败时再试 v1 models
    if not reachable:
        try:
            async with httpx.AsyncClient(timeout=6) as client:
                r = await client.get(f"{LMS_URL}/api/v1/models", headers=_headers())
                reachable = r.status_code == 200
        except Exception:
            pass
    return {"service": "ok", "lms_url": LMS_URL, "sdk_host": SDK_HOST,
            "lms_reachable": reachable, "sdk_reachable": sdk_ok}


@app.get("/api/models")
async def list_models():
    return await _proxy("GET", "/api/v1/models")


class LoadRequest(BaseModel):
    model: str
    context_length: Optional[int] = None
    eval_batch_size: Optional[int] = None
    flash_attention: Optional[bool] = None
    num_experts: Optional[int] = None
    offload_kv_cache_to_gpu: Optional[bool] = None
    # 增强参数（走 SDK）
    gpu_ratio: Optional[float] = None
    kv_k_quant: Optional[str] = None
    kv_v_quant: Optional[str] = None
    # GPU 选择（走 SDK GpuSetting）
    gpu_main: Optional[int] = None          # 主 GPU
    gpu_disabled: Optional[list[int]] = None  # 禁用的 GPU
    gpu_split: Optional[str] = None           # 拆分策略 evenly/favorMainGpu


@app.post("/api/models/load")
async def load_model(req: LoadRequest):
    """加载模型。带 GPU/KV 参数时走 SDK 通道（实验性），失败自动回退 REST。"""
    use_sdk = (req.gpu_ratio is not None or req.kv_k_quant or req.kv_v_quant
               or req.gpu_main is not None or req.gpu_disabled or req.gpu_split)
    if not use_sdk:
        body = req.model_dump(exclude_none=True, exclude={"gpu_ratio", "kv_k_quant", "kv_v_quant"})
        body["echo_load_config"] = True
        return await _proxy("POST", "/api/v1/models/load", body)

    # SDK 通道（带超时，失败自动回退 REST）
    try:
        result = await _sdk_call(_load_with_sdk_sync, 300, req.model, req.model_dump(exclude_none=True))
        return result
    except Exception as e:
        logger.warning("SDK 加载失败(%s)，回退 REST: %s", req.model, repr(e)[:200])
        # 回退：不带 GPU/KV 参数
        body = {"model": req.model, "echo_load_config": True}
        for k in ("context_length", "eval_batch_size", "flash_attention", "num_experts", "offload_kv_cache_to_gpu"):
            v = getattr(req, k)
            if v is not None:
                body[k] = v
        try:
            result = await _proxy("POST", "/api/v1/models/load", body)
            result["warning"] = "GPU/KV 参数未生效（LM Studio 后端不支持动态调整），已按默认参数加载"
            return result
        except Exception as e2:
            raise HTTPException(status_code=502, detail=f"SDK 加载失败且回退失败: {repr(e)[:200]} / {repr(e2)[:100]}")


class UnloadRequest(BaseModel):
    instance_id: str


@app.post("/api/models/unload")
async def unload_model(req: UnloadRequest):
    return await _proxy("POST", "/api/v1/models/unload", {"instance_id": req.instance_id})


class DownloadRequest(BaseModel):
    model: str
    quantization: Optional[str] = None


@app.post("/api/models/download")
async def download_model(req: DownloadRequest):
    body = {"model": req.model}
    if req.quantization and req.quantization.strip():
        body["quantization"] = req.quantization.strip()
    try:
        result = await _proxy("POST", "/api/v1/models/download", body)
    except HTTPException as e:
        # 社区模型（HF）不能用短 ID，自动转完整 URL 重试
        # 覆盖两种错误：community models 提示 与 not found（目录中不存在但 HF 可能存在）
        detail = str(e.detail)
        if not req.model.startswith(("http://", "https://")) and ("community models" in detail or "not found" in detail):
            url = f"https://huggingface.co/{req.model}"
            logger.info("下载重试: 短ID转URL %s", url)
            retry_body = {**body, "model": url}
            result = await _proxy("POST", "/api/v1/models/download", retry_body)
            # 记录总大小
            if isinstance(result, dict) and result.get("total_size_bytes"):
                _record_size(url.rstrip("/").split("/")[-1], result["total_size_bytes"])
            return result
        raise
    # 记录总大小（供系统活动下载显示）
    if isinstance(result, dict) and result.get("total_size_bytes"):
        _record_size(req.model.rstrip("/").split("/")[-1], result["total_size_bytes"])
    return result


@app.get("/api/models/download/status/{job_id}")
async def download_status(job_id: str):
    return await _proxy("GET", f"/api/v1/models/download/status/{job_id}")


# ---------- 删除模型 ----------

def _sdk_get_model_path_sync(client, model_key: str) -> Optional[str]:
    for m in client.llm.list_downloaded():
        if getattr(m, "model_key", None) == model_key:
            return getattr(m, "path", None)
    return None


# 模型根目录候选（多根支持：SDK path 可能是 ID 而非文件路径，需搜索定位）
MODELS_ROOTS = [r.strip() for r in os.environ.get(
    "LMS_MODELS_DIR", "/models-root/LMS,/models-root/Model/LMS").split(",") if r.strip()]


def _resolve_model_files(model_key: str, display_name: Optional[str], rel_path: Optional[str]) -> list:
    """解析模型本地文件：SDK 路径优先，找不到则按模型名关键词递归搜索。"""
    keywords = []
    if model_key:
        keywords.append(model_key.split("/")[-1].lower())
    if display_name:
        keywords.append(display_name.lower().replace(" ", "-"))
        keywords.append(display_name.lower().replace(" ", ""))
    candidates = []
    for root in MODELS_ROOTS:
        if not os.path.isdir(root):
            continue
        root_real = os.path.realpath(root)
        # 1. SDK 相对路径直接拼接
        if rel_path:
            full = os.path.realpath(os.path.join(root_real, rel_path))
            if os.path.isfile(full):
                candidates.append(full)
            elif os.path.isdir(full):
                for fn in os.listdir(full):
                    if fn.lower().endswith(".gguf") and not fn.startswith("downloading_"):
                        candidates.append(os.path.join(full, fn))
        # 2. 关键词递归搜索
        for dirpath, _, filenames in os.walk(root_real):
            for fn in filenames:
                if fn.lower().endswith(".gguf") and not fn.startswith("downloading_"):
                    low = fn.lower()
                    if any(k and k in low for k in keywords):
                        full = os.path.join(dirpath, fn)
                        if full not in candidates:
                            candidates.append(full)
    # 去重 + 根目录安全检查
    result = []
    for c in candidates:
        cr = os.path.realpath(c)
        if any(cr.startswith(os.path.realpath(r) + os.sep) for r in MODELS_ROOTS if os.path.isdir(r)):
            if cr not in result:
                result.append(cr)
    return result


@app.post("/api/models/delete")
async def delete_model(req: DownloadRequest):
    """删除本地模型文件（不可恢复，含路径安全检查）。
    使用 POST+body 传模型 key（key 含斜杠，避免路径编码问题）。"""
    model_key = req.model
    # 1. 若已加载则先卸载
    try:
        data = await _proxy("GET", "/api/v1/models")
        for m in data.get("models", []):
            if m.get("key") == model_key:
                for inst in (m.get("loaded_instances") or []):
                    try:
                        await _proxy("POST", "/api/v1/models/unload", {"instance_id": inst["id"]})
                    except Exception:
                        pass
    except Exception:
        pass

    # 2. 获取 SDK 相对路径 + 显示名（用于关键词匹配）
    rel = None
    try:
        rel = await _sdk_call(_sdk_get_model_path_sync, 60, model_key)
    except Exception:
        pass
    display = None
    try:
        data = await _proxy("GET", "/api/v1/models")
        m = next((x for x in data.get("models", []) if x.get("key") == model_key), None)
        if m:
            display = m.get("display_name")
    except Exception:
        pass

    # 3. 解析候选文件
    files = await run_in_threadpool(_resolve_model_files, model_key, display, rel)
    if not files:
        raise HTTPException(status_code=404,
                            detail=f"未找到模型「{model_key}」的本地文件（已检查目录: {MODELS_ROOTS}）")

    # 4. 删除：先主文件，再 mmproj
    main_files = [f for f in files if not os.path.basename(f).lower().startswith("mmproj")]
    mmproj_files = [f for f in files if os.path.basename(f).lower().startswith("mmproj")]
    deleted = []
    for f in main_files + mmproj_files:
        try:
            os.remove(f)
            deleted.append(f)
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"删除失败 {f}: {e}")

    # 5. 目录内无其他模型文件则删除目录
    for d in set(os.path.dirname(f) for f in deleted):
        try:
            remain = [f for f in os.listdir(d) if f.lower().endswith((".gguf", ".safetensors", ".bin", ".pt"))]
            if not remain:
                os.rmdir(d)
                deleted.append(d)
        except Exception:
            pass

    return {"deleted": deleted, "note": "若模型列表仍显示，请在 LM Studio 中刷新或重启"}


# ---------- HF 模型搜索（SDK） ----------

@app.get("/api/search")
async def search_models(q: str = "", limit: int = 8):
    limit = max(1, min(limit, 20))
    try:
        return await _sdk_call(_search_models_sync, 90, q, limit)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"搜索失败: {repr(e)[:200]}")


# ---------- SSE 流式聊天 ----------

class ChatRequest(BaseModel):
    model: str
    messages: list[dict[str, Any]]
    temperature: Optional[float] = 0.7
    max_tokens: Optional[int] = -1
    top_p: Optional[float] = None
    stream: bool = False


@app.post("/api/chat")
async def chat(req: ChatRequest):
    """非流式聊天（带 stats）。"""
    body = {"model": req.model, "messages": req.messages, "temperature": req.temperature,
            "max_tokens": req.max_tokens, "stream": False}
    if req.top_p is not None:
        body["top_p"] = req.top_p
    return await _proxy("POST", "/api/v0/chat/completions", body)


@app.post("/api/chat/stream")
async def chat_stream(req: ChatRequest):
    """SSE 流式聊天：转发 LM Studio 的流式输出。"""
    body = {"model": req.model, "messages": req.messages, "temperature": req.temperature,
            "max_tokens": req.max_tokens, "stream": True}
    if req.top_p is not None:
        body["top_p"] = req.top_p

    async def event_gen():
        try:
            async with httpx.AsyncClient(timeout=300) as client:
                async with client.stream("POST", f"{LMS_URL}/api/v0/chat/completions",
                                         headers=_headers(), json=body) as r:
                    if r.status_code >= 400:
                        text = (await r.aread()).decode(errors="replace")[:300]
                        yield f"event: error\ndata: {text}\n\n"
                        return
                    async for line in r.aiter_lines():
                        if line.startswith("data:"):
                            yield line + "\n\n"
        except Exception as e:
            yield f"event: error\ndata: {repr(e)}\n\n"

    return StreamingResponse(event_gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------- 内存预估 ----------

# KV cache 估算参数：按参数规模选择 (n_layers, n_embd, gqa)
def _arch_profile(m):
    arch = (m.get("architecture") or "").lower()
    params_str = (m.get("params_string") or "").lower()
    n_params = 0
    for unit, mult in [("t", 1e12), ("b", 1e9), ("m", 1e6)]:
        if unit in params_str:
            try:
                n_params = float(params_str.split(unit)[0].strip().split("-")[0]) * mult
            except Exception:
                pass
            break
    if "moe" in arch:
        # MoE 模型 KV cache 与 dense 相同量级（按主参数量）
        n_params = n_params * 0.35
    if n_params >= 60e9:
        return 96, 8192, 8
    if n_params >= 20e9:
        return 64, 5120, 8
    if n_params >= 7e9:
        return 32, 4096, 8
    if n_params >= 3e9:
        return 36, 3072, 8
    return 28, 2048, 4


@app.get("/api/estimate")
async def estimate(model: str, context_length: int = 8192, kv_quant: str = "q8_0",
                   gpu_ratio: float = 1.0, offload_kv: bool = True):
    """估算加载模型所需内存（±30%，仅供参考）。"""
    try:
        data = await _proxy("GET", "/api/v1/models")
    except Exception:
        data = {"models": []}
    m = next((x for x in data.get("models", []) if x.get("key") == model), None)
    if not m:
        raise HTTPException(status_code=404, detail="模型不存在")

    weight_bytes = m.get("size_bytes") or 0
    n_layers, n_embd, gqa = _arch_profile(m)

    kv_bytes = {"f16": 2.0, "q8_0": 1.0, "q4_0": 0.5, "q4_1": 0.5625,
                "q5_0": 0.6875, "q5_1": 0.75, "f32": 4.0}.get(kv_quant.lower(), 1.0)
    ctx = max(1, int(context_length))
    kv_cache_gb = (n_layers * 2 * ctx * n_embd / gqa * kv_bytes) / (1024 ** 3)

    weight_gb = weight_bytes / (1024 ** 3)
    ratio = max(0.0, min(1.0, float(gpu_ratio)))
    # VRAM = 权重卸载部分 + (KV 卸载到 GPU ? KV : 0)
    vram_gb = weight_gb * ratio + (kv_cache_gb if offload_kv else 0)
    ram_gb = weight_gb * (1 - ratio) + (0 if offload_kv else kv_cache_gb)

    return {
        "model": model, "weight_gb": round(weight_gb, 2),
        "kv_cache_gb": round(kv_cache_gb, 2),
        "vram_gb": round(vram_gb, 2), "ram_gb": round(ram_gb, 2),
        "n_layers": n_layers, "n_embd": n_embd, "gqa": gqa,
        "note": "估算值（±30%），仅供参考",
    }


# ---------- LM Studio 原生日志监听 ----------

LMS_LOGS_DIR = os.environ.get("LMS_LOGS_DIR", "/lm-logs")


def _latest_log_file() -> Optional[str]:
    """返回最近修改的 LM Studio 日志文件。"""
    best, best_mtime = None, -1
    try:
        for root, _, files in os.walk(LMS_LOGS_DIR):
            for fn in files:
                if fn.endswith(".log"):
                    p = os.path.join(root, fn)
                    try:
                        mt = os.path.getmtime(p)
                    except Exception:
                        continue
                    if mt > best_mtime:
                        best, best_mtime = p, mt
    except Exception:
        pass
    return best


def _parse_log_line(line: str) -> dict:
    """解析 LM Studio 日志行: [2026-08-12 21:40:57][DEBUG] message"""
    m = re.match(r"\[([^\]]+)\]\[([A-Z]+)\]\s?(.*)", line)
    if m:
        msg = m.group(3)
        cat = "perf" if ("tokens per second" in msg or "slot print_timing" in msg) else "app"
        return {"time": m.group(1), "level": m.group(2), "cat": cat, "msg": msg}
    return {"time": "", "level": "INFO", "cat": "app", "msg": line.strip()}


def _read_tail(path: str, bytes_limit: int = 2_000_000) -> list:
    """读取文件末尾最多 bytes_limit 字节，按行分割。"""
    try:
        size = os.path.getsize(path)
        start = max(0, size - bytes_limit)
        with open(path, "rb") as f:
            f.seek(start)
            data = f.read()
        return data.decode(errors="replace").splitlines()
    except Exception:
        return []


@app.get("/api/lms-logs")
async def lms_logs(limit: int = 200, level: str = "", q: str = "", perf_only: bool = False):
    """查询 LM Studio 原生日志（最新文件）。"""
    path = _latest_log_file()
    if not path:
        return {"file": None, "logs": []}
    items = []
    for line in _read_tail(path):
        entry = _parse_log_line(line)
        if not entry["msg"]:
            continue
        if level and entry["level"] != level:
            continue
        if perf_only and entry["cat"] != "perf":
            continue
        if q and q.lower() not in entry["msg"].lower():
            continue
        items.append(entry)
    return {"file": os.path.basename(path), "logs": items[-limit:]}


@app.get("/api/lms-logs/stream")
async def lms_logs_stream():
    """SSE 实时推送 LM Studio 原生日志（每 1.5s 增量读取）。"""
    async def gen():
        last_path, offset = None, 0
        # 初始定位到当前文件末尾（历史日志由 /api/lms-logs 提供）
        first_path = _latest_log_file()
        if first_path and os.path.exists(first_path):
            offset = os.path.getsize(first_path)
            last_path = first_path
        while True:
            try:
                path = _latest_log_file()
                if path != last_path:
                    last_path, offset = path, 0
                if path and os.path.exists(path):
                    size = os.path.getsize(path)
                    if size >= offset:
                        with open(path, "rb") as f:
                            f.seek(offset)
                            data = f.read()
                        offset = size
                        for line in data.decode(errors="replace").splitlines():
                            if line.strip():
                                entry = _parse_log_line(line)
                                yield f"data: {json.dumps(entry, ensure_ascii=False)}\n\n"
            except Exception:
                pass
            await asyncio.sleep(1.5)
        yield ": closed\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------- 活动下载（扫描 .part 文件，可显示所有下载含外部任务） ----------

_active_snap = {}  # path -> (timestamp, size)
_META_FILE = os.environ.get("LMS_META_FILE", "/models-root/.lms-meta.json")


def _load_meta() -> dict:
    try:
        with open(_META_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {"sizes": []}


def _record_size(keyword: str, size: int):
    if not keyword or not size:
        return
    try:
        meta = _load_meta()
        sizes = meta.setdefault("sizes", [])
        for s in sizes:
            if s["keyword"].lower() == keyword.lower():
                s["size"] = size
                break
        else:
            sizes.append({"keyword": keyword, "size": size})
        with open(_META_FILE, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False)
    except Exception:
        pass


def _match_total(target_name: str) -> Optional[int]:
    """按文件名关键词匹配已知总大小。"""
    try:
        low = target_name.lower()
        for s in _load_meta().get("sizes", []):
            kw = (s.get("keyword") or "").lower()
            if kw and kw in low:
                return s.get("size")
    except Exception:
        pass
    return None


# ---------- 下载续传（断点恢复 timeout 停止的任务） ----------

class ResumeRequest(BaseModel):
    path: str  # .part 相对路径，如 publisher/repo/downloading_xxx.gguf.part


def _resume_download_sync(client, repo: str, quant: Optional[str], fname_key: str) -> str:
    """通过 SDK 精确续传：搜索 repo → 匹配文件名（规范化包含匹配）→ download()（自动断点续传）。"""
    def _norm(s):
        return re.sub(r"[\s\-_\.]", "", (s or "")).lower()
    try:
        results = client.repository.search_models(repo, limit=5)
    except Exception as e:
        raise RuntimeError(f"搜索模型失败: {repr(e)[:120]}")
    target = _norm(fname_key) if fname_key else ""
    for r in results:
        name = (r.search_result.name or "").lower()
        if repo.lower() not in name:
            continue
        try:
            opts = r.get_download_options()
        except Exception:
            continue
        candidates = []
        for o in opts:
            info = o.info
            display = getattr(info, "name", "") or ""
            q = (getattr(info, "quantization", "") or "").upper()
            # 1) 文件名关键词包含匹配（最高优先级）
            if target:
                if target in _norm(display) or _norm(display) in target:
                    candidates.append(o)
                    continue
            # 2) 量化匹配兜底
            if quant and q == quant.upper():
                candidates.append(o)
        if candidates:
            # 优先精确文件名匹配，其次量化
            exact = [o for o in candidates if target and (target in _norm(getattr(o.info, "name", "") or ""))]
            o = exact[0] if exact else candidates[0]
            display = getattr(o.info, "name", "") or repo
            # 阻塞下载（在后台线程执行），LM Studio 检测 .part 续传
            o.download()
            return display
    raise RuntimeError(f"未找到匹配的模型选项: {repo} quant={quant}")


@app.post("/api/downloads/resume")
async def resume_download(req: ResumeRequest):
    """发起下载续传（后台执行，立即返回）。"""
    parts = req.path.strip("/").split("/")
    if len(parts) < 3:
        raise HTTPException(status_code=400, detail="无效的下载路径")
    publisher, repo = parts[0], parts[1]
    fname = parts[-1].replace("downloading_", "").replace(".part", "")
    m = re.search(r"(IQ\d+_[A-Z0-9_]+|Q\d+_[A-Z0-9_]+|Q\d+[A-Z]?)", fname)
    quant = m.group(1) if m else None

    async def _bg():
        try:
            display = await _sdk_call(_resume_download_sync, 3600, repo, quant, fname.replace(".gguf", ""))
            logger.info("续传完成/进行中: %s", display)
        except Exception as e:
            logger.warning("续传失败 %s: %s", fname, repr(e)[:150])

    asyncio.create_task(_bg())
    return {"status": "started", "file": fname, "repo": f"{publisher}/{repo}",
            "quant": quant, "message": f"已发起续传（后台进行，可在系统活动下载查看进度）"}


class CancelRequest(BaseModel):
    path: str  # .part 相对路径


@app.post("/api/downloads/cancel")
async def cancel_download(req: CancelRequest):
    """取消下载：删除 .part 文件，LM Studio 下载任务随即失败停止。"""
    rel = req.path.strip("/")
    if ".." in rel.split("/"):
        raise HTTPException(status_code=400, detail="非法路径")
    rp = None
    for r in MODELS_ROOTS:
        if not os.path.isdir(r):
            continue
        cand = os.path.realpath(os.path.join(r, rel))
        if cand.startswith(os.path.realpath(r) + os.sep):
            rp = cand
            break
    if rp is None:
        raise HTTPException(status_code=400, detail="路径不在模型目录内")
    if not rp.endswith(".part"):
        raise HTTPException(status_code=400, detail="只能取消 .part 下载文件")
    try:
        os.remove(rp)
    except FileNotFoundError:
        pass
    except OSError as e:
        raise HTTPException(status_code=500, detail=f"删除失败: {e}")
    return {"status": "cancelled", "path": rel}


@app.post("/api/cleanup/empty-dirs")
async def cleanup_empty_dirs():
    """清理模型目录中的空文件夹（递归删除不含任何文件的空目录）。"""
    deleted = []
    for root in MODELS_ROOTS:
        if not os.path.isdir(root):
            continue
        base = os.path.realpath(root)
        # 从最深到最浅收集空目录（不含任何文件）
        for dirpath, dirnames, filenames in os.walk(base, topdown=False):
            if os.path.realpath(dirpath) == base:
                continue
            try:
                if not os.listdir(dirpath):
                    os.rmdir(dirpath)
                    deleted.append(os.path.relpath(dirpath, base))
            except OSError:
                pass
    return {"deleted": deleted, "count": len(deleted)}


@app.get("/api/downloads/active")
async def active_downloads():
    import time as _time
    now = _time.time()
    result = []
    try:
        for root in MODELS_ROOTS:
            if not os.path.isdir(root):
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                for fn in filenames:
                    if fn.startswith("downloading_") and fn.endswith(".part"):
                        full = os.path.join(dirpath, fn)
                        try:
                            st = os.stat(full)
                        except Exception:
                            continue
                        rel = os.path.relpath(full, root)
                        size = st.st_size
                        speed = 0.0
                        prev = _active_snap.get(full)
                        if prev:
                            dt = now - prev[0]
                            if 0 < dt < 30:
                                speed = (size - prev[1]) / dt
                        _active_snap[full] = (now, size)
                        target = rel.replace("downloading_", "").replace(".part", "")
                        result.append({
                            "path": target,
                            "size": size,
                            "speed": max(0.0, speed),
                            "total": _match_total(target),
                            "target": rel,
                        })
    except Exception:
        pass
    # 清理已不存在的快照
    for k in list(_active_snap):
        if not os.path.exists(k):
            _active_snap.pop(k, None)
    return {"downloads": result}


# ---------- 静态前端 ----------

@app.middleware("http")
async def no_cache_static(request, call_next):
    """静态资源禁用缓存，避免旧版 JS/CSS 残留。"""
    response = await call_next(request)
    if request.url.path.endswith((".html", ".js", ".css")):
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    return response


app.mount("/", StaticFiles(directory=os.path.join(os.path.dirname(__file__), "static"), html=True), name="static")
