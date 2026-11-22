import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  errorBlock,
  escapeHtml,
  formatBytes,
  formatDate,
  formatDuration,
  formatPercent,
  loadingBlock,
  progressClass,
} from "../ui.js";

export async function renderOverview(root, ctx) {
  const { user } = ctx;
  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>你好，${escapeHtml(user.username)}</h2>
        </div>
        <div class="toolbar">
          <button class="md-button tonal" id="overview-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>
      <div id="overview-content">${loadingBlock("正在获取服务概览…")}</div>
    </section>
  `;

  const content = root.querySelector("#overview-content");
  const refreshButton = root.querySelector("#overview-refresh");
  let loading = false;
  let disposed = false;

  async function load(showLoading = true) {
    if (loading || disposed) return;
    loading = true;
    if (showLoading) content.innerHTML = loadingBlock("正在获取服务概览…");
    try {
      const data = await api.get("/api/dashboard/overview");
      if (disposed) return;
      content.innerHTML = renderOverviewContent(data, user);
    } catch (error) {
      if (disposed) return;
      content.innerHTML = errorBlock(error.message || "无法获取仪表板数据。");
    } finally {
      loading = false;
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  refreshButton?.addEventListener("click", () => {
    refreshButton.disabled = true;
    load(true).finally(() => {
      if (refreshButton) refreshButton.disabled = false;
    });
  });

  await load(true);

  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") load(false);
  }, 30_000);

  return () => {
    disposed = true;
    window.clearInterval(timer);
  };
}

function renderOverviewContent(data, user) {
  const service = data.service || {};
  const maintenance = service.mode === "maintenance";
  const system = data.system;

  const serviceCard = `
    <article class="stat-card">
      <div class="stat-top">
        <span class="stat-label">服务状态</span>
        <span class="stat-icon">${icon(maintenance ? "build" : "check")}</span>
      </div>
      <p class="stat-value">${maintenance ? "维护中" : "运行中"}</p>
      ${
        service.updatedAt
          ? `<p class="stat-caption">上次切换：${escapeHtml(
              formatDate(service.updatedAt),
            )}</p>`
          : ""
      }
    </article>
  `;

  const userCard = `
    <article class="stat-card hero-stat">
      <div class="stat-top">
        <span class="stat-label">总用户数</span>
        <span class="stat-icon">${icon("users")}</span>
      </div>
      <p class="stat-value">${escapeHtml(String(data.totalUsers ?? 0))}</p>
    </article>
  `;

  const maintenanceBanner = maintenance
    ? `<div class="service-banner warning">
        ${icon("warning")}
        <span>维护模式已开启。</span>
      </div>`
    : "";

  if (!system) {
    return `
      <div class="stat-grid">
        ${userCard}
        ${serviceCard}
      </div>
      ${maintenanceBanner}
    `;
  }

  const cpu = system.cpu || {};
  const memory = system.memory || {};
  const disk = system.disk;
  const load = system.load || {};

  const diskCard = disk
    ? `
      <article class="metric-card">
        <div class="metric-head">
          <span class="stat-icon">${icon("storage")}</span>
          <div class="metric-title">
            <strong>磁盘占用</strong>
            <span>${escapeHtml(disk.path || "数据盘")}</span>
          </div>
        </div>
        <div class="metric-value-row">
          <span class="metric-value">${formatPercent(disk.usagePercent)}</span>
          <span class="metric-unit">已使用</span>
        </div>
        <div class="progress-track"><div class="${progressClass(
          disk.usagePercent,
        )}" style="width:${clampPercent(disk.usagePercent)}%"></div></div>
        <div class="metric-meta">
          <span>${escapeHtml(formatBytes(disk.usedBytes))} 已用</span>
          <span>${escapeHtml(formatBytes(disk.totalBytes))} 总量</span>
        </div>
      </article>
    `
    : `
      <article class="metric-card">
        <div class="metric-head">
          <span class="stat-icon">${icon("storage")}</span>
          <div class="metric-title">
            <strong>磁盘占用</strong>
          </div>
        </div>
        <div class="service-banner">${icon("info")}<span>无法读取磁盘指标。</span></div>
      </article>
    `;

  return `
    <div class="stat-grid">
      ${userCard}
      ${serviceCard}
    </div>
    ${maintenanceBanner}
    <div class="metric-grid">
      <article class="metric-card">
        <div class="metric-head">
          <span class="stat-icon">${icon("memory")}</span>
          <div class="metric-title">
            <strong>CPU 使用率</strong>
            <span>${escapeHtml(String(cpu.cores ?? "—"))} 个逻辑核心</span>
          </div>
        </div>
        <div class="metric-value-row">
          <span class="metric-value">${formatPercent(cpu.usagePercent)}</span>
        </div>
        <div class="progress-track"><div class="${progressClass(
          cpu.usagePercent,
        )}" style="width:${clampPercent(cpu.usagePercent)}%"></div></div>
        <div class="metric-meta">
          <span>采样时间 ${escapeHtml(formatDate(system.sampledAt))}</span>
          <span>${escapeHtml(system.hostname || "")}</span>
        </div>
      </article>

      <article class="metric-card">
        <div class="metric-head">
          <span class="stat-icon">${icon("memory")}</span>
          <div class="metric-title">
            <strong>内存占用</strong>
          </div>
        </div>
        <div class="metric-value-row">
          <span class="metric-value">${formatPercent(memory.usagePercent)}</span>
          <span class="metric-unit">已使用</span>
        </div>
        <div class="progress-track"><div class="${progressClass(
          memory.usagePercent,
        )}" style="width:${clampPercent(memory.usagePercent)}%"></div></div>
        <div class="metric-meta">
          <span>${escapeHtml(formatBytes(memory.usedBytes))} 已用</span>
          <span>${escapeHtml(formatBytes(memory.totalBytes))} 总量</span>
        </div>
      </article>

      ${diskCard}

      <article class="metric-card">
        <div class="metric-head">
          <span class="stat-icon">${icon("speed")}</span>
          <div class="metric-title">
            <strong>系统负载</strong>
          </div>
        </div>
        <div class="load-grid">
          <div class="load-item"><strong>${formatLoad(load.one)}</strong><span>1 分钟</span></div>
          <div class="load-item"><strong>${formatLoad(load.five)}</strong><span>5 分钟</span></div>
          <div class="load-item"><strong>${formatLoad(load.fifteen)}</strong><span>15 分钟</span></div>
        </div>
        <div class="metric-meta">
          <span>${icon("schedule", "small")} 已运行 ${escapeHtml(
            formatDuration(system.uptimeSeconds),
          )}</span>
          <span>${escapeHtml(system.platform || "")} / ${escapeHtml(system.arch || "")}</span>
        </div>
      </article>
    </div>
  `;
}

function clampPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.min(100, number));
}

function formatLoad(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2) : "—";
}
