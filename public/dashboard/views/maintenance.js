import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  confirmDialog,
  errorBlock,
  escapeHtml,
  formatDate,
  loadingBlock,
  toast,
} from "../ui.js";

export async function renderMaintenance(root) {
  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>维护模式</h2>
        </div>
        <div class="toolbar">
          <button class="md-button tonal" id="maintenance-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>
      <div id="maintenance-content">${loadingBlock("正在读取服务状态…")}</div>
    </section>
  `;

  const content = root.querySelector("#maintenance-content");
  const refreshButton = root.querySelector("#maintenance-refresh");
  let requestId = 0;

  async function load(showLoading = true) {
    const id = ++requestId;
    if (showLoading) content.innerHTML = loadingBlock("正在读取服务状态…");
    if (refreshButton) refreshButton.disabled = true;
    try {
      const state = await api.get("/api/superadmin/service-state");
      if (id !== requestId) return;
      content.innerHTML = renderState(state);
      bindSwitch(state);
    } catch (error) {
      if (id !== requestId) return;
      content.innerHTML = errorBlock(error.message || "无法读取服务状态。");
    } finally {
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  function bindSwitch(state) {
    const checkbox = content.querySelector("#maintenance-switch");
    if (!checkbox) return;
    checkbox.addEventListener("change", async () => {
      const nextMode = checkbox.checked ? "maintenance" : "running";
      const confirmed = await confirmDialog({
        title: nextMode === "maintenance" ? "开启维护模式" : "恢复服务运行",
        message:
          nextMode === "maintenance"
            ? "普通用户将无法访问下载、账户和邮件接口；管理员及以上不受影响。"
            : "普通用户将立即恢复访问。",
        confirmLabel: nextMode === "maintenance" ? "开启维护" : "恢复运行",
        danger: nextMode === "maintenance",
      });

      if (!confirmed) {
        checkbox.checked = state.mode === "maintenance";
        return;
      }

      checkbox.disabled = true;
      try {
        const updated = await api.put("/api/superadmin/service-state", {
          mode: nextMode,
        });
        toast(
          updated.mode === "maintenance" ? "维护模式已开启。" : "服务已恢复运行。",
          "success",
        );
        await load(false);
      } catch (error) {
        checkbox.checked = state.mode === "maintenance";
        checkbox.disabled = false;
        toast(error.message || "服务状态切换失败。", "error");
      }
    });
  }

  refreshButton.addEventListener("click", () => load(true));
  await load(true);
}

function renderState(state) {
  const maintenance = state.mode === "maintenance";
  return `
    <div class="maintenance-card">
      <div class="maintenance-hero">
        <span class="maintenance-icon">${icon(maintenance ? "build" : "check")}</span>
        <div class="maintenance-copy">
          <h3>${maintenance ? "服务维护中" : "服务运行中"}</h3>
          ${
            state.updatedAt
              ? `<p>上次切换时间：${escapeHtml(formatDate(state.updatedAt))}</p>`
              : ""
          }
        </div>
      </div>

      <div class="maintenance-toggle">
        <div class="maintenance-toggle-copy">
          <strong>维护模式</strong>
        </div>
        <label class="switch" title="切换维护模式">
          <input id="maintenance-switch" type="checkbox" ${
            maintenance ? "checked" : ""
          } aria-label="切换维护模式" />
          <span class="switch-track"></span>
        </label>
      </div>
    </div>
  `;
}
