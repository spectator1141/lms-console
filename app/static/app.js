/* ========== LMS Console v2 前端逻辑 ========== */
"use strict";

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  models: [],
  health: null,
  downloads: new Map(),
  drawerModel: null,
  chatBusy: false,
  searchResults: [],
  chats: [],
  activeChatId: null,
};

const DL_STORAGE_KEY = "lms_download_jobs";

function saveDownloadJobs() {
  const jobs = [...state.downloads.entries()].map(([id, info]) => ({ id, label: info.label }));
  try { localStorage.setItem(DL_STORAGE_KEY, JSON.stringify(jobs)); } catch { /* 忽略 */ }
}

function restoreDownloadJobs() {
  try {
    const jobs = JSON.parse(localStorage.getItem(DL_STORAGE_KEY) || "[]");
    jobs.forEach((j) => { if (j.id && j.label) trackDownload(j.id, j.label); });
  } catch { /* 忽略 */ }
}

const fmt = {
  bytes(n) {
    if (!n && n !== 0) return "—";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 100 ? 0 : 1)} ${u[i]}`;
  },
  speed(bps) { return bps ? `${fmt.bytes(bps)}/s` : ""; },
  pct(done, total) { return total ? Math.min(100, (done / total) * 100) : 0; },
  mb(v) { return v != null ? `${Math.round(v / 1024)} GB` : "—"; },
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function api(path, opts = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(path, { headers: { "Content-Type": "application/json" }, signal: ctrl.signal, ...opts });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const detail = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail || data);
      throw new Error(detail || `HTTP ${r.status}`);
    }
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("请求超时");
    throw e;
  } finally { clearTimeout(timer); }
}

/* ========== 连接状态 ========== */
async function refreshHealth() {
  const dot = $("#conn-dot"), text = $("#conn-text"), url = $("#lms-url"), sdk = $("#stat-sdk");
  try {
    state.health = await api("/api/health");
    const dotM = $("#conn-dot-m"), textM = $("#conn-text-m");
    if (state.health.lms_reachable) {
      dot.className = "dot ok"; text.textContent = "LMS 已连接"; url.textContent = state.health.lms_url;
      if (dotM) { dotM.className = "dot ok"; textM.textContent = "已连接"; }
    } else {
      dot.className = "dot bad"; text.textContent = "LMS 不可达"; url.textContent = state.health.lms_url;
      if (dotM) { dotM.className = "dot bad"; textM.textContent = "不可达"; }
    }
    sdk.textContent = state.health.sdk_reachable ? "可用" : "不可用";
    sdk.style.color = state.health.sdk_reachable ? "var(--ok)" : "var(--danger)";
  } catch (e) {
    dot.className = "dot bad"; text.textContent = "服务异常"; url.textContent = "—";
  }
}

/* ========== 模型库 ========== */
async function loadModels() {
  $("#model-count").textContent = "加载中…";
  try {
    const data = await api("/api/models");
    state.models = data.models || [];
    renderModels();
    refreshChatModels();
    const loaded = state.models.filter((m) => (m.loaded_instances || []).length > 0).length;
    $("#stat-models").textContent = state.models.length;
    $("#stat-loaded").textContent = loaded;
    $("#model-count").textContent = `${state.models.filter(renderFilter).length} / ${state.models.length} 个模型`;
  } catch (e) {
    $("#model-count").textContent = `加载失败：${e.message}`;
    toast(e.message, "err");
  }
}

function renderFilter(m) {
  const q = $("#filter-q").value.trim().toLowerCase();
  const ft = $("#filter-type").value, fs = $("#filter-state").value;
  if (ft && m.type !== ft) return false;
  const loaded = (m.loaded_instances || []).length > 0;
  if (fs === "loaded" && !loaded) return false;
  if (fs === "unloaded" && loaded) return false;
  if (q && !`${m.display_name} ${m.key} ${m.publisher}`.toLowerCase().includes(q)) return false;
  return true;
}

function sortModels(list) {
  const s = $("#sort-by").value;
  if (s === "size") return [...list].sort((a, b) => (b.size_bytes || 0) - (a.size_bytes || 0));
  if (s === "name") return [...list].sort((a, b) => (a.display_name || "").localeCompare(b.display_name || ""));
  if (s === "params") return [...list].sort((a, b) => (b.size_bytes || 0) - (a.size_bytes || 0));
  return list;
}

function renderModels() {
  const grid = $("#model-grid");
  const empty = $("#empty-models");
  let list = sortModels(state.models.filter(renderFilter));
  $("#model-count").textContent = `${list.length} / ${state.models.length} 个模型`;

  if (!list.length) { grid.innerHTML = ""; empty.hidden = false; return; }
  empty.hidden = true;

  grid.innerHTML = list.map((m) => {
    const isEmb = m.type === "embedding";
    const inst = m.loaded_instances || [];
    const loaded = inst.length > 0;
    const quant = m.quantization?.name || "—";
    const caps = [];
    if (m.capabilities?.vision) caps.push("Vision");
    if (m.capabilities?.trained_for_tool_use) caps.push("Tool Use");
    if (m.capabilities?.reasoning) caps.push("Reasoning");
    const instHtml = loaded ? `<div class="instance">
      <span class="k">ctx</span> <span class="v">${inst[0].config?.context_length ?? "—"}</span> ·
      <span class="k">batch</span> <span class="v">${inst[0].config?.eval_batch_size ?? "—"}</span> ·
      <span class="k">flash</span> <span class="v">${inst[0].config?.flash_attention ? "on" : "off"}</span>
    </div>` : "";
    return `<div class="card ${loaded ? "loaded" : ""}" onclick="openDrawer('${escAttr(m.key)}')">
      <div class="card-head">
        <div>
          <div class="card-name">${esc(m.display_name)}</div>
          <div class="card-key">${esc(m.key)}</div>
        </div>
        <span class="badge ${isEmb ? "emb" : "llm"}">${isEmb ? "Embed" : "LLM"}</span>
      </div>
      <div class="card-meta">
        <span>量化 <b>${esc(quant)}</b></span>
        <span>大小 <b>${fmt.bytes(m.size_bytes)}</b></span>
        ${m.params_string ? `<span>参数 <b>${esc(m.params_string)}</b></span>` : ""}
        ${m.architecture ? `<span>${esc(m.architecture)}</span>` : ""}
      </div>
      ${caps.length ? `<div class="tags">${caps.map((c) => `<span class="tag">${c}</span>`).join("")}</div>` : ""}
      ${loaded ? `<div class="tags"><span class="badge loaded">已加载</span></div>` : ""}
      ${instHtml}
      <div class="card-actions">
        <button class="btn ${loaded ? "ghost" : "primary"} sm" onclick="event.stopPropagation();openDrawer('${escAttr(m.key)}')">${loaded ? "重新配置" : "加载配置"}</button>
        ${loaded ? `<button class="btn danger sm" onclick="event.stopPropagation();unloadModel('${escAttr(inst[0].id)}')">卸载</button>` : ""}
        <button class="btn danger sm" onclick="event.stopPropagation();deleteModel('${escAttr(m.key)}','${escAttr(m.display_name)}')">删除</button>
      </div>
    </div>`;
  }).join("");
}

function escAttr(s) { return esc(s); }

/* ========== 详情抽屉 ========== */
let drawerCtx = 8192, drawerGpu = 1.0, drawerKv = "q8_0";

function openDrawer(key) {
  const m = state.models.find((x) => x.key === key);
  if (!m) return;
  state.drawerModel = m;
  $("#dt-name").textContent = m.display_name;
  $("#dt-key").textContent = m.key;
  const inst = m.loaded_instances?.[0]?.config;
  drawerCtx = inst?.context_length || Math.min(8192, m.max_context_length || 8192);
  drawerGpu = 1.0;
  drawerKv = "q8_0";

  const isEmb = m.type === "embedding";
  const caps = [];
  if (m.capabilities?.vision) caps.push("Vision");
  if (m.capabilities?.trained_for_tool_use) caps.push("Tool Use");
  if (m.capabilities?.reasoning) caps.push("Reasoning");

  $("#dt-body").innerHTML = `
    <div class="section-title">基本信息</div>
    <div class="info-row"><span class="k">类型</span><span class="v">${isEmb ? "Embedding" : "LLM"}</span></div>
    <div class="info-row"><span class="k">架构</span><span class="v">${esc(m.architecture || "—")}</span></div>
    <div class="info-row"><span class="k">量化</span><span class="v">${esc(m.quantization?.name || "—")}</span></div>
    <div class="info-row"><span class="k">大小</span><span class="v">${fmt.bytes(m.size_bytes)}</span></div>
    <div class="info-row"><span class="k">参数</span><span class="v">${esc(m.params_string || "—")}</span></div>
    <div class="info-row"><span class="k">最大上下文</span><span class="v">${(m.max_context_length || 0).toLocaleString()} tokens</span></div>
    <div class="info-row"><span class="k">格式</span><span class="v">${esc(m.format || "—")}</span></div>
    ${caps.length ? `<div class="info-row"><span class="k">能力</span><span class="v">${caps.join(" / ")}</span></div>` : ""}
    ${inst ? `<div class="info-row"><span class="k">当前配置</span><span class="v mono">ctx=${inst.context_length} batch=${inst.eval_batch_size} flash=${inst.flash_attention ? "on" : "off"}</span></div>` : ""}

    ${isEmb ? "" : `
    <div class="section-title">加载配置</div>
    <div class="cfg-grid">
      <div class="field full">
        <label>上下文长度 <span class="sub">最大 ${(m.max_context_length || 0).toLocaleString()}</span></label>
        <input type="number" id="cfg-ctx" value="${drawerCtx}" min="256" step="256">
        <div class="presets">
          ${[4096, 8192, 16384, 32768, 65536, 131072].map((c) => `<button class="chip ${drawerCtx === c ? "sel" : ""}" data-ctx="${c}">${c / 1024}K</button>`).join("")}
          <button class="chip ${drawerCtx === (m.max_context_length || 0) ? "sel" : ""}" data-ctx="max">MAX</button>
        </div>
      </div>
      <div class="field full">
        <label>GPU 卸载档位</label>
        <div class="gpu-slider-row">
          <input type="range" id="cfg-gpu" min="0" max="100" step="5" value="${Math.round(drawerGpu * 100)}">
          <span class="gpu-pct" id="gpu-pct">100%</span>
        </div>
        <div class="presets">
          <button class="chip" data-gpu="100">满速</button>
          <button class="chip" data-gpu="75">75%</button>
          <button class="chip" data-gpu="50">50%</button>
          <button class="chip" data-gpu="25">25%</button>
          <button class="chip" data-gpu="0">纯CPU</button>
        </div>
      </div>
      <div class="field">
        <label>主 GPU</label>
        <select id="cfg-gpumain"><option value="">自动</option></select>
      </div>
      <div class="field">
        <label>禁用 GPU</label>
        <div id="cfg-gpudis" class="gpu-dis"></div>
      </div>
      <div class="field full">
        <label>GPU 拆分策略</label>
        <select id="cfg-gpusplit">
          <option value="">默认</option>
          <option value="evenly">均匀分配</option>
          <option value="favorMainGpu">主 GPU 优先</option>
        </select>
      </div>
      <div class="field">
        <label>KV Cache 量化</label>
        <select id="cfg-kv">
          <option value="q8_0" ${drawerKv === "q8_0" ? "selected" : ""}>q8_0（推荐）</option>
          <option value="f16">f16（精度高）</option>
          <option value="q4_0">q4_0（省显存）</option>
          <option value="f32">f32（不量化）</option>
        </select>
      </div>
      <div class="field">
        <label>评估批大小</label>
        <input type="number" id="cfg-batch" value="${inst?.eval_batch_size || 512}" min="1" step="16">
      </div>
      <div class="field">
        <label>MoE 专家数 <span class="sub">仅 MoE</span></label>
        <input type="number" id="cfg-experts" placeholder="默认" min="1">
      </div>
      <div class="field">
        <label>Flash Attention</label>
        <select id="cfg-flash">
          <option value="true" ${inst?.flash_attention === false ? "" : "selected"}>开启</option>
          <option value="false" ${inst?.flash_attention === false ? "selected" : ""}>关闭</option>
        </select>
      </div>
      <div class="field full">
        <label>KV Cache 卸载到 GPU</label>
        <label class="switch"><input type="checkbox" id="cfg-kvoff" checked><span class="track"></span><span>将 KV Cache 放入显存（速度更快，显存占用更高）</span></label>
      </div>
      <div class="field full">
        <div class="experimental">⚠ 说明：GPU 选择参数由 LM Studio 的「记住的配置」生效。建议先在 LM Studio 客户端设置一次单卡加载（如禁用某 GPU），此后本界面加载会自动沿用该配置。</div>
      </div>
      <div class="field full">
        <label class="switch"><input type="checkbox" id="cfg-remember" checked><span class="track"></span><span>记住此配置（下次打开自动填充）</span></label>
      </div>
    </div>

    <div class="section-title">内存预估</div>
    <div class="est-box" id="est-box">计算中…</div>
    `}

    ${isEmb ? `<div class="experimental">Embedding 模型使用默认配置加载。</div>` : ""}
  `;

  $("#dt-unload").hidden = !(inst && inst.length > 0);
  $("#dt-unload").onclick = () => unloadModel(inst[0].id);
  $("#dt-delete").hidden = false;
  $("#dt-delete").onclick = () => deleteModel(m.key, m.display_name);

  // 事件绑定（MAX 档位 = 模型最大上下文）
  const chipVal = (ch) => ch.dataset.ctx === "max" ? (m.max_context_length || 0) : Number(ch.dataset.ctx);
  $$("#dt-body .chip").forEach((c) => c.addEventListener("click", () => {
    $$("#dt-body .chip").forEach((x) => x.classList.toggle("sel", x === c));
    $("#cfg-ctx").value = chipVal(c);
    updateEstimate();
  }));
  ["cfg-ctx", "cfg-batch", "cfg-experts", "cfg-flash"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", updateEstimate);
  });
  const gpu = $("#cfg-gpu");
  gpu.addEventListener("input", () => { $("#gpu-pct").textContent = gpu.value + "%"; updateEstimate(); });
  $$("#dt-body .chip[data-gpu]").forEach((ch) => ch.addEventListener("click", () => {
    gpu.value = ch.dataset.gpu;
    $("#gpu-pct").textContent = ch.dataset.gpu + "%";
    updateEstimate();
  }));
  // 填充 GPU 列表（主GPU选择 + 禁用勾选）
  fillGpuControls();
  $("#cfg-kv").addEventListener("change", updateEstimate);
  $("#cfg-kvoff").addEventListener("change", updateEstimate);

  $("#dt-load").onclick = confirmLoadDrawer;

  // 读取记住的配置并填充
  try {
    const saved = JSON.parse(localStorage.getItem(`lms_cfg_${m.key}`) || "null");
    if (saved) {
      if (saved.context_length) { $("#cfg-ctx").value = saved.context_length; drawerCtx = saved.context_length; }
      if (saved.gpu_ratio !== undefined && saved.gpu_ratio !== null) {
        const gp = Math.round(saved.gpu_ratio * 100);
        $("#cfg-gpu").value = gp; $("#gpu-pct").textContent = gp + "%";
      }
      if (saved.kv_quant) $("#cfg-kv").value = saved.kv_quant;
      if (saved.batch) $("#cfg-batch").value = saved.batch;
      if (saved.experts) $("#cfg-experts").value = saved.experts;
      if (saved.flash !== undefined) $("#cfg-flash").value = String(saved.flash);
      if (saved.kvoff !== undefined) $("#cfg-kvoff").checked = saved.kvoff;
      $("#cfg-remember").checked = saved.remember !== false;
      const savedCtx = Number(saved.context_length);
      $$("#dt-body .chip").forEach((c) => {
        const cv = c.dataset.ctx === "max" ? (m.max_context_length || 0) : Number(c.dataset.ctx);
        c.classList.toggle("sel", cv === savedCtx);
      });
      toast("已应用记住的配置", "ok");
    }
  } catch { /* 配置损坏时忽略 */ }

  $("#drawer-mask").hidden = false;
  $("#drawer").hidden = false;
  updateEstimate();
}

function closeDrawer() {
  $("#drawer-mask").hidden = true;
  $("#drawer").hidden = true;
  state.drawerModel = null;
}

async function updateEstimate() {
  const m = state.drawerModel;
  if (!m || m.type === "embedding") return;
  try {
    const ctx = Number($("#cfg-ctx").value) || 8192;
    const kv = $("#cfg-kv").value;
    const gpu = (Number($("#cfg-gpu").value) || 0) / 100;
    const kvoff = $("#cfg-kvoff").checked;
    const r = await api(`/api/estimate?model=${encodeURIComponent(m.key)}&context_length=${ctx}&kv_quant=${kv}&gpu_ratio=${gpu}&offload_kv=${kvoff}`);
    $("#est-box").innerHTML = `
      <div class="est-row"><span class="k">模型权重</span><span class="v">${r.weight_gb} GB</span></div>
      <div class="est-row"><span class="k">KV Cache（${ctx.toLocaleString()} ctx）</span><span class="v">${r.kv_cache_gb} GB</span></div>
      <div class="est-row"><span class="k">预计显存 VRAM</span><span class="v vram">≈ ${r.vram_gb} GB</span></div>
      <div class="est-row"><span class="k">预计内存 RAM</span><span class="v ram">≈ ${r.ram_gb} GB</span></div>
      <div class="est-note">${r.note}（架构 ${r.n_layers}L / ${r.n_embd}d / GQA${r.gqa}）</div>
    `;
  } catch (e) {
    $("#est-box").innerHTML = `<div class="est-note">预估失败：${esc(e.message)}</div>`;
  }
}

async function confirmLoadDrawer() {
  const m = state.drawerModel;
  if (!m) return;
  const btn = $("#dt-load");
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "正在加载…（大模型约需1-2分钟）";
  try {
    const ctx = Number($("#cfg-ctx").value) || undefined;
    const maxCtx = m.max_context_length || 0;
    if (maxCtx && ctx > maxCtx) { toast(`上下文 ${ctx} 超过上限 ${maxCtx}`, "err"); btn.disabled = false; btn.textContent = orig; return; }
    const body = {
      model: m.key,
      context_length: ctx,
      eval_batch_size: Number($("#cfg-batch").value) || undefined,
      num_experts: Number($("#cfg-experts").value) || undefined,
      flash_attention: $("#cfg-flash").value === "true",
      offload_kv_cache_to_gpu: $("#cfg-kvoff").checked,
      gpu_ratio: (Number($("#cfg-gpu").value) || 0) / 100,
      kv_k_quant: $("#cfg-kv").value,
      kv_v_quant: $("#cfg-kv").value,
      gpu_main: Number($("#cfg-gpumain").value) || undefined,
      gpu_disabled: getGpuDisabled().length ? getGpuDisabled() : undefined,
      gpu_split: $("#cfg-gpusplit").value || undefined,
    };
    // 记住/清除配置
    if ($("#cfg-remember").checked) {
      localStorage.setItem(`lms_cfg_${m.key}`, JSON.stringify({
        context_length: body.context_length,
        gpu_ratio: body.gpu_ratio,
        kv_quant: $("#cfg-kv").value,
        batch: body.eval_batch_size,
        experts: body.num_experts,
        flash: body.flash_attention,
        kvoff: body.offload_kv_cache_to_gpu,
        remember: true,
      }));
      toast("配置已记住（下次自动填充）", "ok");
    } else {
      localStorage.removeItem(`lms_cfg_${m.key}`);
    }
    const r = await api("/api/models/load", { method: "POST", body: JSON.stringify(body) }, 600000);
    const secs = r.load_time_seconds ? `，耗时 ${r.load_time_seconds.toFixed(1)}s` : "";
    toast(`✅ ${m.display_name} 加载成功${secs}`, "ok");
    if (r.warning) toast(r.warning, "warn");
    closeDrawer();
    loadModels();
  } catch (e) {
    toast(`加载失败：${e.message}`, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

async function unloadModel(instanceId) {
  try {
    await api("/api/models/unload", { method: "POST", body: JSON.stringify({ instance_id: instanceId }) });
    toast("已卸载", "ok");
    closeDrawer();
    loadModels();
  } catch (e) {
    toast(`卸载失败：${e.message}`, "err");
  }
}

async function deleteModel(modelKey, displayName) {
  if (!confirm(`确定删除模型「${displayName}」？

此操作会删除本地模型文件，不可恢复！
（已加载时会先自动卸载）`)) return;
  try {
    const r = await api("/api/models/delete", { method: "POST", body: JSON.stringify({ model: modelKey }) }, 120000);
    toast(`✅ 已删除 ${displayName}`, "ok");
    if (r.note) toast(r.note, "warn");
    closeDrawer();
    loadModels();
  } catch (e) {
    toast(`删除失败：${e.message}`, "err");
  }
}

/* ========== 搜索下载 ========== */
async function doSearch() {
  const q = $("#search-q").value.trim();
  const box = $("#search-results");
  if (!q) { toast("请输入搜索关键词", "err"); return; }
  box.innerHTML = `<div class="empty"><p class="sub">搜索中…</p></div>`;
  try {
    const results = await api(`/api/search?q=${encodeURIComponent(q)}&limit=8`, {}, 60000);
    state.searchResults = results;
    if (!results.length) { box.innerHTML = `<div class="empty"><p>未找到结果</p><p class="sub">试试更短的名称，或使用下方「直接下载」</p></div>`; return; }
    box.innerHTML = results.map((r, i) => {
      const optsHtml = r.options?.length
        ? r.options.map((o) => {
            const q = o.quant ? ` · ${o.quant}` : "";
            const size = o.size_bytes ? ` · ${fmt.bytes(o.size_bytes)}` : "";
            const rec = o.recommended ? " ★推荐" : "";
            const label = `${o.name || r.name}${q}${size}`;
            return `<option value="${escAttr(o.quant)}" data-label="${escAttr(label)}">${esc(label + rec)}</option>`;
          }).join("")
        : `<option value="" data-label="${escAttr(r.name)}">${esc(r.identifier)}</option>`;
      return `
      <div class="sr-item">
        <div class="sr-head">
          <div>
            <div class="sr-name">${esc(r.name)}${r.exact ? ' <span class="badge llm">精确</span>' : ""}${r.staff_pick ? ' <span class="badge loaded">推荐</span>' : ""}</div>
            <div class="sr-id">${esc(r.identifier)}</div>
          </div>
        </div>
        <div class="sr-opts">
          <select id="opt-${i}">${optsHtml}</select>
          <button class="btn primary sm" onclick="downloadSearch(${i})">下载</button>
        </div>
      </div>`;
    }).join("");
  } catch (e) {
    box.innerHTML = `<div class="empty"><p class="sub">搜索失败：${esc(e.message)}</p></div>`;
  }
}

async function downloadSearch(i) {
  const r = state.searchResults[i];
  const sel = $(`#opt-${i}`);
  const quant = sel.value; // 所选量化（如 Q8_0）
  const label = sel.options[sel.selectedIndex]?.dataset.label || r.name;
  // 搜索结果来自 HF，直接用完整 URL（LM Studio 社区模型只接受 URL）
  const modelId = `https://huggingface.co/${r.identifier}`;
  try {
    const res = await api("/api/models/download", {
      method: "POST",
      body: JSON.stringify({ model: modelId, quantization: quant || undefined }),
    });
    if (res.status === "already_downloaded") { toast("该模型已下载", "ok"); loadModels(); }
    else if (res.job_id) { toast("下载任务已创建", "ok"); trackDownload(res.job_id, label); }
    else toast(JSON.stringify(res), "");
  } catch (e) {
    toast(`下载失败：${e.message}`, "err");
  }
}

async function startDownload() {
  const model = $("#dl-model").value.trim();
  const quant = $("#dl-quant").value.trim();
  if (!model) { toast("请输入模型 ID 或 HF 链接", "err"); return; }
  const btn = $("#btn-download");
  btn.disabled = true;
  try {
    const r = await api("/api/models/download", { method: "POST", body: JSON.stringify({ model, quantization: quant || undefined }) });
    if (r.status === "already_downloaded") { toast("该模型已下载", "ok"); loadModels(); }
    else if (r.job_id) { toast("下载任务已创建", "ok"); trackDownload(r.job_id, model); }
  } catch (e) {
    toast(`创建下载失败：${e.message}`, "err");
  } finally { btn.disabled = false; }
}

function trackDownload(jobId, label) {
  if (state.downloads.has(jobId)) return;
  $("#empty-tasks").hidden = true;
  const box = $("#dl-tasks");
  const el = document.createElement("div");
  el.className = "dl-task";
  el.innerHTML = `<div class="row"><span class="name">${esc(label)}</span><span class="status">排队中…</span></div><div class="progress"><div></div></div>`;
  box.prepend(el);
  const info = { el, timer: null, label };
  state.downloads.set(jobId, info);
  saveDownloadJobs();
  const tick = async () => {
    try {
      const d = await api(`/api/models/download/status/${jobId}`);
      const [nameEl, statusEl] = [el.querySelector(".name"), el.querySelector(".status")];
      const bar = el.querySelector(".progress > div");
      const done = d.downloaded_bytes ?? 0, total = d.total_size_bytes ?? 0;
      bar.style.width = `${fmt.pct(done, total)}%`;
      if (d.status === "downloading") {
        statusEl.textContent = `${fmt.bytes(done)} / ${fmt.bytes(total)} · ${fmt.speed(d.bytes_per_second)} · ${Math.round(fmt.pct(done, total))}%`;
        if (d.estimated_completion) statusEl.title = `预计完成: ${new Date(d.estimated_completion).toLocaleTimeString()}`;
      } else if (d.status === "completed") {
        statusEl.textContent = "✓ 完成"; statusEl.className = "status done"; bar.style.width = "100%";
        clearInterval(info.timer); state.downloads.delete(jobId); saveDownloadJobs();
        loadModels(); setTimeout(() => el.remove(), 8000);
      } else if (d.status === "failed") {
        statusEl.textContent = "✕ 失败"; statusEl.className = "status fail";
        clearInterval(info.timer); state.downloads.delete(jobId); saveDownloadJobs();
      } else { statusEl.textContent = d.status; }
    } catch { /* 继续轮询 */ }
  };
  info.timer = setInterval(tick, 1500);
  tick();
}

/* ========== Markdown 渲染（轻量自包含，无外部依赖） ========== */
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function renderMD(src) {
  if (!src) return "";
  let text = String(src).replace(/\r\n/g, "\n");

  // 1. 提取代码块
  const codeBlocks = [];
  text = text.replace(/```(\w*)\n([\s\S]*?)```/g, (m, lang, code) => {
    const id = "__CB" + codeBlocks.length + "__";
    codeBlocks.push({ lang, code: code.replace(/\n$/, "") });
    return id;
  });

  // 2. 行内代码
  text = text.replace(/`([^`\n]+)`/g, (m, c) => "<code>" + escapeHtml(c) + "</code>");

  // 3. 转义剩余 HTML
  text = escapeHtml(text);

  // 4. 链接
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    (m, t, url) => '<a href="' + url + '" target="_blank" rel="noopener">' + t + "</a>");

  // 5. 标题
  text = text.replace(/^### (.*)$/gm, "<h4>$1</h4>");
  text = text.replace(/^## (.*)$/gm, "<h3>$1</h3>");
  text = text.replace(/^# (.*)$/gm, "<h2>$1</h2>");

  // 6. 引用
  text = text.replace(/^&gt; (.*)$/gm, "<blockquote>$1</blockquote>");

  // 7. 粗体/斜体
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");

  // 8. 无序列表
  const ulMatch = text.match(/(?:^|\n)((?:[*-] .*\n?)+)/g);
  if (ulMatch) {
    ulMatch.forEach((m) => {
      const items = m.trim().split("\n").map((l) => "<li>" + l.replace(/^[*-] /, "") + "</li>").join("");
      text = text.replace(m, "\n<ul>" + items + "</ul>\n");
    });
  }
  // 9. 有序列表
  const olMatch = text.match(/(?:^|\n)((?:\d+\. .*\n?)+)/g);
  if (olMatch) {
    olMatch.forEach((m) => {
      const items = m.trim().split("\n").map((l) => "<li>" + l.replace(/^\d+\. /, "") + "</li>").join("");
      text = text.replace(m, "\n<ol>" + items + "</ol>\n");
    });
  }

  // 10. 分隔线
  text = text.replace(/\n---+\n/g, "\n<hr>\n");

  // 11. 段落
  text = text.split(/\n{2,}/).map((p) => {
    const t = p.trim();
    if (!t) return "";
    if (/^<(h\d|ul|ol|blockquote|hr|table)/.test(t)) return t;
    return "<p>" + t + "</p>";
  }).join("\n");
  // 单行换行
  text = text.replace(/\n/g, "<br>");

  // 12. 还原代码块
  text = text.replace(/__CB(\d+)__/g, (m, i) => {
    const b = codeBlocks[Number(i)];
    const lang = b.lang ? '<span class="code-lang">' + escapeHtml(b.lang) + "</span>" : "";
    return '<div class="code-block"><div class="code-head">' + lang + '<button class="code-copy" onclick="copyCode(this)">复制</button></div><pre><code>' + escapeHtml(b.code) + "</code></pre></div>";
  });

  return text;
}

function copyCode(btn) {
  const code = btn.closest(".code-block").querySelector("code").textContent;
  navigator.clipboard?.writeText(code).then(() => {
    const old = btn.textContent;
    btn.textContent = "✓ 已复制";
    setTimeout(() => { btn.textContent = old; }, 1500);
  }).catch(() => {});
}

/* ========== 会话管理（本地持久化） ========== */
const CHATS_KEY = "lms_chats";

function newChatObj() {
  return { id: "c" + Date.now() + Math.random().toString(36).slice(2, 6), title: "新对话", createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
}

function loadChats() {
  try { state.chats = JSON.parse(localStorage.getItem(CHATS_KEY) || "[]"); } catch { state.chats = []; }
  if (!state.chats.length) state.chats = [newChatObj()];
  if (!state.chats.some((x) => x.id === state.activeChatId)) state.activeChatId = state.chats[0].id;
}

function saveChats() {
  try { localStorage.setItem(CHATS_KEY, JSON.stringify(state.chats)); } catch { /* 忽略 */ }
}

function activeChat() {
  return state.chats.find((x) => x.id === state.activeChatId) || state.chats[0];
}

function newChat() {
  const chat = newChatObj();
  state.chats.unshift(chat);
  state.activeChatId = chat.id;
  saveChats();
  renderChatList();
  renderChat();
}

function deleteChat(id, ev) {
  if (ev) ev.stopPropagation();
  const chat = state.chats.find((x) => x.id === id);
  if (!confirm(`删除对话「${chat?.title || "新对话"}」？`)) return;
  state.chats = state.chats.filter((x) => x.id !== id);
  if (!state.chats.length) state.chats = [newChatObj()];
  if (state.activeChatId === id) state.activeChatId = state.chats[0].id;
  saveChats();
  renderChatList();
  renderChat();
}

function switchChat(id) {
  state.activeChatId = id;
  saveChats();
  renderChatList();
  renderChat();
}

function renderChatList() {
  const box = $("#chats-list");
  if (!box) return;
  box.innerHTML = state.chats.map((chat) => {
    const active = chat.id === state.activeChatId;
    return `<div class="chat-item ${active ? "active" : ""}" onclick="switchChat('${chat.id}')" title="${esc(chat.title)}">
      <span class="chat-item-title">${esc(chat.title || "新对话")}</span>
      <button class="chat-item-del" onclick="deleteChat('${chat.id}', event)" title="删除对话">✕</button>
    </div>`;
  }).join("");
}

function renderChat() {
  const chat = activeChat();
  if (!chat) return;
  const msgs = $("#messages");
  // 重建 hint（它是 messages 的子元素，清空时会一起被删）
  msgs.innerHTML = `<div class="msg hint-msg" id="chat-hint">
    <p>选择一个已加载的模型开始对话。</p>
    <p class="sub">如果没有模型，请到「模型库」加载一个。</p>
  </div>`;
  const hint = $("#chat-hint");
  hint.hidden = chat.messages.length > 0;
  chat.messages.forEach((m) => renderMessage(m));
  $("#chat-stats").textContent = "";
}

function renderMessage(m) {
  if (m.role === "user") addMsg("user", m.content);
  else if (m.role === "assistant") addMsg("assistant", m.content, true);
  else if (m.role === "thinking") {
    const th = addThinkingMsg();
    th.querySelector(".tk-body").innerHTML = renderMD(m.content);
    th.querySelector(".tk-toggle").textContent = "🧠 思考过程（点击展开）";
  } else if (m.role === "error") addMsg("error", m.content);
}

function pushMsg(role, content) {
  const chat = activeChat();
  if (!chat) return;
  chat.messages.push({ role, content });
  chat.updatedAt = Date.now();
  if (chat.title === "新对话" && role === "user") {
    chat.title = (content || "新对话").slice(0, 20) + ((content || "").length > 20 ? "…" : "");
  }
  saveChats();
  renderChatList();
}

/* ========== GPU 监控 ========== */
let gpuInfo = { gpus: [], error: null };

async function refreshGpu() {
  try {
    const d = await api("/api/gpu", {}, 10000);
    gpuInfo = d;
    const list = d.gpus || [];
    const box = $("#gpu-list");
    const errEl = $("#gpu-err");
    if (errEl) errEl.textContent = d.error || "";
    if (!list.length) {
      if (box) box.innerHTML = `<div class="sub" style="padding:4px 8px">${esc(d.error || "无 GPU")}</div>`;
      return;
    }
    if (!box) return;
    renderGpuPage();
    box.innerHTML = list.map((g) => {
      const util = g.util_pct ?? 0;
      const memPct = g.mem_total_mb ? Math.round((g.mem_used_mb / g.mem_total_mb) * 100) : 0;
      const memText = g.mem_used_mb != null ? `${Math.round(g.mem_used_mb / 1024)}/${Math.round(g.mem_total_mb / 1024)}G` : "—";
      return `<div class="gpu-row" title="${esc(g.name)} (${esc(g.driver || "")})">
        <div class="gpu-row-top">
          <span class="gpu-name">GPU${g.index} ${esc(shortGpuName(g.name))}</span>
          <span class="gpu-util ${util > 80 ? "hot" : ""}">${util}%</span>
        </div>
        <div class="gpu-bar"><div style="width:${Math.max(util, memPct)}%"></div></div>
        <div class="gpu-row-bottom">
          <span>${memText}</span><span>${g.temp_c ?? "—"}°C</span><span>${g.power_w ?? "—"}W</span>
        </div>
      </div>`;
    }).join("");
  } catch { /* 静默 */ }
}

function shortGpuName(name) {
  const m = String(name || "").match(/(RTX|GTX|A[0-9]+|T[0-9]+|H[0-9]+|V100|A100)[^ ]*/);
  return m ? m[0] : String(name || "").slice(0, 12);
}

function fillGpuControls() {
  const mainSel = $("#cfg-gpumain");
  const disBox = $("#cfg-gpudis");
  if (!mainSel || !disBox) return;
  const gpus = gpuInfo.gpus || [];
  if (!gpus.length) {
    mainSel.innerHTML = `<option value="">自动（无GPU数据）</option>`;
    disBox.innerHTML = `<span class="sub">无 GPU 信息</span>`;
    return;
  }
  mainSel.innerHTML = `<option value="">自动</option>` + gpus.map((g) =>
    `<option value="${g.index}">GPU${g.index} ${esc(shortGpuName(g.name))}</option>`).join("");
  disBox.innerHTML = gpus.map((g) =>
    `<label class="gpu-dis-item"><input type="checkbox" value="${g.index}"><span>GPU${g.index}</span></label>`).join("");
}

function getGpuDisabled() {
  const checks = $$("#cfg-gpudis input:checked");
  return checks.map((x) => Number(x.value));
}

function renderGpuPage() {
  const grid = $("#gpu-grid");
  const summary = $("#gpu-summary");
  if (!grid) return;
  const gpus = gpuInfo.gpus || [];
  if (!gpus.length) {
    grid.innerHTML = `<div class="empty"><p>${esc(gpuInfo.error || "无 GPU 数据")}</p><p class="sub">点击右上角刷新重试</p></div>`;
    if (summary) summary.innerHTML = "";
    return;
  }
  const totalMem = gpus.reduce((s, g) => s + (g.mem_total_mb || 0), 0);
  const usedMem = gpus.reduce((s, g) => s + (g.mem_used_mb || 0), 0);
  grid.innerHTML = gpus.map((g) => {
    const util = g.util_pct ?? 0;
    const memPct = g.mem_total_mb ? Math.min(100, Math.round((g.mem_used_mb / g.mem_total_mb) * 100)) : 0;
    const clkPct = g.clk_max_mhz ? Math.round((g.clk_sm_mhz / g.clk_max_mhz) * 100) : 0;
    return `<div class="gpu-card">
      <div class="gpu-card-head">
        <div><div class="gpu-card-name">GPU${g.index} ${esc(g.name)}</div>
        <div class="mono">${esc(g.driver || "")}</div></div>
        <div class="gpu-card-util ${util > 80 ? "hot" : ""}">${util}%</div>
      </div>
      <div class="gpu-metric">
        <div class="gm-head"><span>GPU 利用率</span><b>${util}%</b></div>
        <div class="gpu-bar big"><div style="width:${util}%"></div></div>
      </div>
      <div class="gpu-metric">
        <div class="gm-head"><span>显存占用</span><b>${fmt.mb(g.mem_used_mb)} / ${fmt.mb(g.mem_total_mb)} (${memPct}%)</b></div>
        <div class="gpu-bar big"><div style="width:${memPct}%"></div></div>
      </div>
      <div class="gpu-metric">
        <div class="gm-head"><span>SM 频率</span><b>${g.clk_sm_mhz ?? "—"} / ${g.clk_max_mhz ?? "—"} MHz</b></div>
        <div class="gpu-bar big"><div style="width:${clkPct}%"></div></div>
      </div>
      <div class="gpu-card-stats">
        <div><span>温度</span><b>${g.temp_c ?? "—"}°C</b></div>
        <div><span>功耗</span><b>${g.power_w ?? "—"} / ${g.power_limit_w ?? "—"} W</b></div>
        <div><span>空闲显存</span><b>${fmt.mb(g.mem_free_mb)}</b></div>
      </div>
    </div>`;
  }).join("");
  if (summary) {
    summary.innerHTML = `<div class="gpu-summary-item"><span>GPU 数量</span><b>${gpus.length}</b></div>
      <div class="gpu-summary-item"><span>显存总计</span><b>${fmt.mb(totalMem)}</b></div>
      <div class="gpu-summary-item"><span>显存已用</span><b>${fmt.mb(usedMem)} (${totalMem ? Math.round(usedMem / totalMem * 100) : 0}%)</b></div>`;
  }
}

/* ========== 聊天（流式） ========== */
function refreshChatModels() {
  const sel = $("#chat-model");
  const loaded = state.models.filter((m) => (m.loaded_instances || []).length > 0);
  sel.innerHTML = loaded.length
    ? loaded.map((m) => `<option value="${escAttr(m.key)}">${esc(m.display_name)}</option>`).join("")
    : `<option value="">— 无已加载模型 —</option>`;
  sel.disabled = loaded.length === 0;
}

function addMsg(role, text, useMD = false) {
  $("#chat-hint").hidden = true;
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (useMD) el.innerHTML = renderMD(text);
  else el.textContent = text;
  $("#messages").appendChild(el);
  $("#messages").scrollTop = $("#messages").scrollHeight;
  return el;
}

function addThinkingMsg() {
  $("#chat-hint").hidden = true;
  const el = document.createElement("div");
  el.className = "msg thinking";
  el.innerHTML = `<span class="tk-toggle">🧠 思考中…（点击展开）</span><div class="tk-body"></div>`;
  el.querySelector(".tk-toggle").addEventListener("click", () => el.classList.toggle("open"));
  $("#messages").appendChild(el);
  $("#messages").scrollTop = $("#messages").scrollHeight;
  return el;
}

function buildMessages() {
  const system = $("#p-system").value.trim();
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  const chat = activeChat();
  if (!chat) return messages;
  chat.messages.forEach((m) => {
    if (m.role === "user" || m.role === "assistant") messages.push({ role: m.role, content: m.content });
    else if (m.role === "thinking") messages.push({ role: "assistant", content: "[思考过程]\n" + m.content });
  });
  return messages;
}

function parseSSE(line, callbacks) {
  if (!line.startsWith("data:")) return;
  const payload = line.slice(5).trim();
  if (payload === "[DONE]") { callbacks.done?.(); return; }
  try {
    const d = JSON.parse(payload);
    if (d.choices?.[0]?.delta) {
      const delta = d.choices[0].delta;
      if (delta.reasoning_content) callbacks.reasoning?.(delta.reasoning_content);
      if (delta.content) callbacks.content?.(delta.content);
    }
    if (d.usage) callbacks.usage?.(d.usage);
  } catch { /* 忽略非 JSON 行 */ }
}

async function sendChat() {
  const input = $("#chat-input");
  const text = input.value.trim();
  const model = $("#chat-model").value;
  if (!text || state.chatBusy) return;
  if (!model) { toast("请先加载一个模型", "err"); return; }

  addMsg("user", text);
  pushMsg("user", text);
  input.value = ""; input.style.height = "auto";
  state.chatBusy = true;
  $("#btn-send").disabled = true;
  $("#btn-send").textContent = "生成中";
  const statsEl = $("#chat-stats");

  const messages = buildMessages();
  messages.push({ role: "user", content: text });

  const stream = $("#p-stream").checked;
  const t0 = performance.now();
  const body = {
    model, messages,
    temperature: Number($("#p-temp").value),
    top_p: Number($("#p-topp").value),
    max_tokens: Number($("#p-maxtokens").value),
  };

  const scrollBottom = () => { $("#messages").scrollTop = $("#messages").scrollHeight; };

  try {
    if (stream) {
      statsEl.innerHTML = `<span class="live">●</span> 生成中…`;
      let asstEl = null, asstBuf = "", thinkEl = null, thinkBuf = "";
      let firstTokenAt = 0, renderTimer = null, lastStatAt = 0;
      let usage = null;

      const scheduleRender = () => {
        if (renderTimer) clearTimeout(renderTimer);
        renderTimer = setTimeout(() => {
          if (asstEl && asstBuf) asstEl.innerHTML = renderMD(asstBuf);
          if (thinkEl && thinkBuf) thinkEl.querySelector(".tk-body").innerHTML = renderMD(thinkBuf);
          scrollBottom();
        }, 80);
      };
      const updateLiveStat = () => {
        const now = performance.now();
        if (now - lastStatAt < 500) return;
        lastStatAt = now;
        const chars = (thinkBuf.length + asstBuf.length);
        const approxTok = Math.max(1, Math.round(chars / 2.8));
        const elapsed = (now - t0) / 1000;
        if (elapsed > 0.5) {
          statsEl.innerHTML = `<span class="live">●</span> 生成中… ${approxTok} tok · ${(approxTok / elapsed).toFixed(1)} tok/s`;
        }
      };

      const r = await fetch("/api/chat/stream", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          parseSSE(line, {
            reasoning: (t) => {
              if (!firstTokenAt) firstTokenAt = performance.now();
              if (!thinkEl) { thinkEl = addThinkingMsg(); }
              thinkBuf += t;
              thinkEl.querySelector(".tk-body").innerHTML = renderMD(thinkBuf);
              thinkEl.querySelector(".tk-toggle").textContent = "🧠 思考中…（点击展开）";
              scrollBottom();
            },
            content: (t) => {
              if (!firstTokenAt) firstTokenAt = performance.now();
              if (!asstEl) { asstEl = addMsg("assistant", "", true); asstBuf = ""; }
              asstBuf += t;
              scheduleRender();
              updateLiveStat();
            },
            done: () => {},
            usage: (u) => { usage = u; },
          });
        }
      }
      if (renderTimer) clearTimeout(renderTimer);
      if (asstEl && asstBuf) asstEl.innerHTML = renderMD(asstBuf);
      if (thinkEl && thinkBuf) {
        thinkEl.querySelector(".tk-body").innerHTML = renderMD(thinkBuf);
        thinkEl.querySelector(".tk-toggle").textContent = `🧠 思考过程（${(thinkBuf.length / 1000).toFixed(1)}K字符，点击展开）`;
      }
      if (asstEl && !asstBuf.trim() && !thinkBuf.trim()) {
        asstEl.innerHTML = "<p>（模型未返回内容）</p>";
      }
      if (thinkBuf) pushMsg("thinking", thinkBuf);
      if (asstBuf) pushMsg("assistant", asstBuf);
      const dt = (performance.now() - t0) / 1000;
      const ttft = firstTokenAt ? ((firstTokenAt - t0) / 1000).toFixed(2) : "—";
      const totalChars = thinkBuf.length + asstBuf.length;
      const tokens = usage?.completion_tokens || Math.round(totalChars / 2.8);
      const tokPerSec = dt > 0.5 ? (tokens / dt).toFixed(1) : "—";
      statsEl.textContent = `${tokPerSec} tok/s · TTFT ${ttft}s · ${tokens} tokens · 总耗时 ${dt.toFixed(1)}s`;
      scrollBottom();
    } else {
      const r = await api("/api/chat", { method: "POST", body: JSON.stringify(body) }, 600000);
      const msg = r.choices?.[0]?.message || {};
      const content = msg.content || "", reasoning = msg.reasoning_content || "";
      if (reasoning) {
        const th = addThinkingMsg();
        th.querySelector(".tk-body").innerHTML = renderMD(reasoning);
        th.querySelector(".tk-toggle").textContent = "🧠 思考过程（点击展开）";
      }
      addMsg("assistant", content || "（模型未返回内容）", true);
      if (reasoning) pushMsg("thinking", reasoning);
      pushMsg("assistant", content || "");
      const s = r.stats || {};
      const dt = ((performance.now() - t0) / 1000).toFixed(1);
      const parts = [];
      if (s.tokens_per_second) parts.push(`${s.tokens_per_second.toFixed(1)} tok/s`);
      if (s.time_to_first_token) parts.push(`TTFT ${s.time_to_first_token}s`);
      if (s.generation_time) parts.push(`生成 ${s.generation_time.toFixed(1)}s`);
      parts.push(`总耗时 ${dt}s`);
      if (r.usage) parts.push(`prompt ${r.usage.prompt_tokens} / 输出 ${r.usage.completion_tokens} tokens`);
      statsEl.textContent = parts.join(" · ");
    }
  } catch (e) {
    addMsg("error", `请求失败：${e.message}`);
    statsEl.textContent = "";
  } finally {
    state.chatBusy = false;
    $("#btn-send").disabled = false;
    $("#btn-send").textContent = "发送";
    input.focus();
  }
}

/* ========== 系统活动下载（扫描 .part 文件） ========== */
async function refreshSysDownloads() {
  const box = $("#sys-downloads");
  const empty = $("#empty-sys");
  try {
    const d = await api("/api/downloads/active");
    const list = d.downloads || [];
    if (!list.length) { box.innerHTML = ""; empty.hidden = false; return; }
    empty.hidden = true;
    box.innerHTML = list.map((x) => {
      const total = x.total || 0;
      const sizeText = total > 0
        ? `${fmt.bytes(x.size)} / ${fmt.bytes(total)} · ${Math.round(fmt.pct(x.size, total))}%`
        : `${fmt.bytes(x.size)}（总大小未知）`;
      const status = x.speed > 0 ? `${sizeText} · ${fmt.speed(x.speed)}` : `${sizeText} · 等待中`;
      const pct = total > 0 ? fmt.pct(x.size, total) : 0;
      return `
      <div class="dl-task">
        <div class="row">
          <span class="name" title="${escAttr(x.target)}">${esc(x.path)}</span>
          <span class="status">${esc(status)}</span>
        </div>
        <div class="progress"><div style="width:${pct}%"></div></div>
        <div class="dl-actions">
          <button class="btn ghost sm" onclick="resumeDownload('${escAttr(x.target)}')" title="断点续传（timeout 停止后使用）">⏸ 继续</button>
          <button class="btn ghost sm danger" onclick="cancelDownload('${escAttr(x.target)}')" title="取消下载并删除未完成文件">✕ 取消</button>
        </div>
      </div>`;
    }).join("");
  } catch { /* 静默 */ }
}

/* ========== 日志监听（LM Studio 原生日志） ========== */
let logES = null, logPaused = false;

function logRowClass(entry) {
  if (entry.level === "ERROR") return "err";
  if (entry.level === "WARN") return "warn";
  if (entry.cat === "perf") return "perf";
  return "";
}

function logFilter(entry) {
  const level = $("#log-level").value;
  const q = $("#log-q").value.trim().toLowerCase();
  const perfOnly = $("#log-perf").checked;
  if (level && entry.level !== level) return false;
  // 仅性能模式：保留性能行 + 错误/警告
  if (perfOnly && entry.cat !== "perf" && entry.level !== "ERROR" && entry.level !== "WARN") return false;
  if (q && !entry.msg.toLowerCase().includes(q)) return false;
  return true;
}

function appendLog(entry, scroll) {
  const box = $("#log-box");
  if (!logFilter(entry)) return;
  const empty = box.querySelector(".empty");
  if (empty) empty.remove();
  const row = document.createElement("div");
  row.className = "log-row " + logRowClass(entry);
  row.innerHTML = `<span class="lt">${esc(entry.time)}</span><span class="ll ${esc((entry.level || "").toLowerCase())}">${esc(entry.level)}</span><span class="lm">${esc(entry.msg)}</span>`;
  box.appendChild(row);
  while (box.children.length > 800) box.removeChild(box.firstChild);
  if (scroll && !logPaused && $("#log-follow").checked) box.scrollTop = box.scrollHeight;
}

async function loadLogHistory() {
  const level = $("#log-level").value;
  const q = $("#log-q").value.trim();
  const perf = $("#log-perf").checked ? "true" : "false";
  const url = `/api/lms-logs?limit=120&perf_only=${perf}${level ? "&level=" + encodeURIComponent(level) : ""}${q ? "&q=" + encodeURIComponent(q) : ""}`;
  try {
    const d = await api(url, {}, 10000);
    $("#log-file").textContent = d.file || "无日志";
    const box = $("#log-box");
    box.innerHTML = "";
    (d.logs || []).forEach((e) => appendLog(e, false));
    if ($("#log-follow").checked) box.scrollTop = box.scrollHeight;
  } catch (e) {
    $("#log-file").textContent = "读取失败";
  }
}

function connectLogStream() {
  if (logES) { logES.close(); logES = null; }
  logPaused = false;
  $("#log-pause").textContent = "暂停";
  logES = new EventSource("/api/lms-logs/stream");
  logES.onmessage = (ev) => {
    try { appendLog(JSON.parse(ev.data), true); } catch { /* 忽略 */ }
  };
  logES.onerror = () => {
    if (logES && logES.readyState === EventSource.CLOSED) {
      $("#log-file").textContent = "连接中断，自动重连中…";
    }
  };
}

function initLogs() {
  loadLogHistory();
  connectLogStream();
  $("#log-level").addEventListener("change", loadLogHistory);
  $("#log-q").addEventListener("input", loadLogHistory);
  $("#log-perf").addEventListener("change", loadLogHistory);
  $("#log-follow").addEventListener("change", () => {
    if ($("#log-follow").checked) {
      const box = $("#log-box");
      box.scrollTop = box.scrollHeight;
    }
  });
  $("#log-clear").addEventListener("click", () => { $("#log-box").innerHTML = ""; });
  $("#log-pause").addEventListener("click", () => {
    if (logPaused) {
      connectLogStream();
    } else {
      logPaused = true;
      if (logES) { logES.close(); logES = null; }
      $("#log-pause").textContent = "继续";
    }
  });
}

/* ========== 下载续传 ========== */
async function resumeDownload(partPath) {
  if (!confirm(`对以下文件发起断点续传？\n\n${partPath}`)) return;
  try {
    const r = await api("/api/downloads/resume", { method: "POST", body: JSON.stringify({ path: partPath }) }, 30000);
    toast(`✅ ${r.message || "已发起续传"}`, "ok");
    setTimeout(refreshSysDownloads, 3000);
  } catch (e) {
    toast(`续传失败：${e.message}`, "err");
  }
}

/* ========== 取消下载 ========== */
async function cancelDownload(partPath) {
  if (!confirm(`取消以下下载？\n（将删除未完成文件）\n\n${partPath}`)) return;
  try {
    const r = await api("/api/downloads/cancel", { method: "POST", body: JSON.stringify({ path: partPath }) }, 30000);
    toast(`✕ 已取消：${r.path.split("/").pop()}`, "ok");
    setTimeout(refreshSysDownloads, 2000);
  } catch (e) {
    toast(`取消失败：${e.message}`, "err");
  }
}

/* ========== 空文件夹清理 ========== */
async function cleanupEmptyDirs() {
  if (!confirm("扫描并删除模型目录中的所有空文件夹？\n（不会影响任何模型文件）")) return;
  try {
    const r = await api("/api/cleanup/empty-dirs", { method: "POST", body: "{}" }, 60000);
    if (r.count > 0) {
      toast(`🧹 已清理 ${r.count} 个空文件夹`, "ok");
      const list = r.deleted.slice(0, 8).map((p) => "· " + p).join("\n");
      alert(`已清理 ${r.count} 个空文件夹：\n\n${list}${r.deleted.length > 8 ? "\n…" : ""}`);
    } else {
      toast("没有发现空文件夹，目录很干净 ✨", "ok");
    }
    setTimeout(refreshSysDownloads, 2000);
  } catch (e) {
    toast(`清理失败：${e.message}`, "err");
  }
}

/* ========== 事件绑定 ========== */
$("#btn-refresh").addEventListener("click", () => { refreshHealth(); loadModels(); });
$("#btn-download").addEventListener("click", startDownload);
$("#btn-search").addEventListener("click", doSearch);
$("#search-q").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
$("#btn-send").addEventListener("click", sendChat);
$("#btn-clear-chat").addEventListener("click", () => {
  const chat = activeChat();
  if (!chat) return;
  if (!confirm("清空当前对话的全部消息？")) return;
  chat.messages = [];
  chat.updatedAt = Date.now();
  saveChats();
  renderChat();
});

$("#btn-new-chat").addEventListener("click", newChat);
$("#chat-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
  setTimeout(() => { e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px"; }, 0);
});
$("#filter-q").addEventListener("input", renderModels);
$("#filter-type").addEventListener("change", renderModels);
$("#filter-state").addEventListener("change", renderModels);
$("#sort-by").addEventListener("change", renderModels);
$("#dt-close").addEventListener("click", closeDrawer);
$("#drawer-mask").addEventListener("click", closeDrawer);
let logsInited = false;
function switchView(view) {
  $$(".side-item, .mnav-item").forEach((x) => x.classList.toggle("active", x.dataset.view === view));
  $("#view-models").hidden = view !== "models";
  $("#view-download").hidden = view !== "download";
  $("#view-chat").hidden = view !== "chat";
  $("#view-logs").hidden = view !== "logs";
  $("#view-gpu").hidden = view !== "gpu";
  if (view === "logs" && !logsInited) { logsInited = true; initLogs(); }
  if (view === "gpu") { renderGpuPage(); }
}
$$(".side-item, .mnav-item").forEach((t) => t.addEventListener("click", () => switchView(t.dataset.view)));
window.addEventListener("resize", () => {
  // 移动端默认收起聊天参数面板
  const params = document.querySelector("#view-chat .params");
  if (params && window.innerWidth < 820) params.removeAttribute("open");
});
["p-temp", "p-topp"].forEach((id) => {
  document.getElementById(id).addEventListener("input", (e) => {
    document.getElementById(id === "p-temp" ? "t-temp" : "t-topp").textContent = e.target.value;
  });
});

window.addEventListener("error", (e) => {
  console.error(e.error || e.message);
  toast(`JS错误: ${e.message} @ ${e.filename?.split("/").pop()}:${e.lineno}`, "err");
});

/* ========== 启动 ========== */
refreshHealth();
loadModels();
refreshChatModels();
loadChats();
renderChatList();
renderChat();
// 移动端默认收起聊天参数面板
if (window.innerWidth < 820) {
  const params = document.querySelector("#view-chat .params");
  if (params) params.removeAttribute("open");
}
restoreDownloadJobs(); // 刷新后恢复进行中的下载任务显示
refreshSysDownloads();
refreshGpu();
setInterval(() => { refreshHealth(); }, 30000);
setInterval(() => { refreshSysDownloads(); }, 5000);
setInterval(() => { refreshGpu(); }, 4000);
$("#gpu-refresh").addEventListener("click", refreshGpu);
