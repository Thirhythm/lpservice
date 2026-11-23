import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  confirmDialog,
  createUploadProgress,
  emptyState,
  errorBlock,
  escapeHtml,
  formatDate,
  loadingBlock,
  safeUrl,
  setButtonBusy,
  toast,
} from "../ui.js";

const LPZ_PATTERN = /\.lpz$/i;

export async function renderMyCharts(root, ctx) {
  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div><h2>我的谱面</h2></div>
        <div class="toolbar">
          <button class="md-button tonal" id="charts-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>
      <div id="charts-banner"></div>
      <div class="table-card">
        <div id="charts-table">${loadingBlock("正在读取谱面…")}</div>
      </div>
    </section>
  `;

  const bannerHost = root.querySelector("#charts-banner");
  const tableHost = root.querySelector("#charts-table");
  const refreshButton = root.querySelector("#charts-refresh");

  let disposed = false;
  let entries = [];
  let requestId = 0;

  async function load(showLoading = true) {
    const id = ++requestId;
    if (showLoading) tableHost.innerHTML = loadingBlock("正在读取谱面…");
    refreshButton.disabled = true;

    try {
      const data = await api.get("/api/charts/mine");
      if (disposed || id !== requestId) return;
      entries = Array.isArray(data.charts) ? data.charts : [];
      renderBanner(Number(data.skipped) || 0);
      tableHost.innerHTML = renderTable(entries);
    } catch (error) {
      if (disposed || id !== requestId) return;
      entries = [];
      bannerHost.innerHTML = "";
      tableHost.innerHTML = errorBlock(error.message || "无法读取谱面。");
    } finally {
      if (!disposed) refreshButton.disabled = false;
    }
  }

  function renderBanner(skipped) {
    bannerHost.innerHTML =
      skipped > 0
        ? `<div class="search-banner">
             ${icon("warning", "small")}
             <span>${skipped} 个谱面包无法读取，已跳过。</span>
           </div>`
        : "";
  }

  function renderTable(items) {
    if (items.length === 0) {
      return emptyState("folder_open", "暂无谱面");
    }

    const rows = items
      .map((entry) => {
        const url = safeUrl(entry.url);
        const statusChip =
          entry.status === "pending"
            ? `<span class="chip tonal">待审核</span>`
            : `<span class="chip success">已上架</span>`;
        return `
          <tr>
            <td>
              <div class="file-name">
                <span class="file-icon">${icon("file")}</span>
                <span class="file-copy">
                  <span class="file-label">${escapeHtml(entry.title || entry.name)}</span>
                  <span>${escapeHtml(entry.name)}</span>
                </span>
              </div>
            </td>
            <td class="col-modified">${escapeHtml(formatDate(entry.modified))}</td>
            <td class="col-status">${statusChip}</td>
            <td class="actions-cell col-actions">
              <div class="action-group">
                <button class="icon-button small" type="button" data-action="download" data-path="${escapeHtml(
                  entry.path,
                )}" title="下载" aria-label="下载 ${escapeHtml(entry.name)}" ${
                  url ? "" : "disabled"
                }>${icon("download", "small")}</button>
                <button class="icon-button small danger" type="button" data-action="delete" data-path="${escapeHtml(
                  entry.path,
                )}" title="删除" aria-label="删除 ${escapeHtml(entry.name)}">${icon(
                  "delete",
                  "small",
                )}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="table-wrap">
        <table class="data-table charts-table">
          <thead>
            <tr>
              <th>谱面</th>
              <th class="col-modified">提交时间</th>
              <th class="col-status">审核状态</th>
              <th class="actions-cell col-actions">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function findEntry(path) {
    return entries.find((entry) => entry.path === path) || null;
  }

  async function deleteEntry(entry) {
    const confirmed = await confirmDialog({
      title: "删除谱面",
      message: `确定永久删除「${entry.title || entry.name}」吗？该操作无法撤销。`,
      confirmLabel: "永久删除",
      danger: true,
    });
    if (!confirmed || disposed) return;

    try {
      await api.post("/api/charts/remove", { path: entry.path });
      toast("已删除。", "success");
      await load(false);
    } catch (error) {
      toast(error.message || "删除失败。", "error");
    }
  }

  tableHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    const entry = findEntry(target.dataset.path);
    if (!entry) return;

    if (target.dataset.action === "download") {
      const url = safeUrl(entry.url);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      else toast("该文件没有可用的下载链接。", "error");
      return;
    }
    if (target.dataset.action === "delete") {
      void deleteEntry(entry);
    }
  });

  refreshButton.addEventListener("click", () => {
    void load(true);
  });

  await load(true);

  return () => {
    disposed = true;
    requestId += 1;
  };
}

export async function renderSubmitChart(root, ctx) {
  const canViewCharts = ctx.user?.role === "user";
  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div><h2>投递谱面</h2></div>
      </div>
      <article class="table-card upload-card">
        <label class="upload-drop" id="chart-drop">
          <input id="chart-file" type="file" accept=".lpz,application/zip" />
          <span class="upload-drop-icon">${icon("upload")}</span>
          <strong id="chart-file-name">选择 .lpz 文件</strong>
        </label>
        <div id="chart-progress"></div>
        <div class="toolbar upload-actions">
          <button class="md-button filled" id="chart-submit" type="button" disabled>
            ${icon("upload")}<span class="button-label">上传</span>
          </button>
          ${
            canViewCharts
              ? `<button class="md-button text" id="chart-goto" type="button">
                   <span class="button-label">查看我的谱面</span>
                 </button>`
              : ""
          }
        </div>
      </article>
    </section>
  `;

  const dropZone = root.querySelector("#chart-drop");
  const fileInput = root.querySelector("#chart-file");
  const fileNameLabel = root.querySelector("#chart-file-name");
  const submitButton = root.querySelector("#chart-submit");
  const gotoButton = root.querySelector("#chart-goto");
  const progressHost = root.querySelector("#chart-progress");
  const progress = createUploadProgress();
  progressHost.appendChild(progress.element);

  let disposed = false;
  let selectedFile = null;

  function setFile(file) {
    if (!file) {
      selectedFile = null;
      fileNameLabel.textContent = "选择 .lpz 文件";
      submitButton.disabled = true;
      return;
    }
    if (!LPZ_PATTERN.test(file.name)) {
      selectedFile = null;
      fileInput.value = "";
      fileNameLabel.textContent = "选择 .lpz 文件";
      submitButton.disabled = true;
      toast("只能上传 .lpz 文件。", "error");
      return;
    }
    selectedFile = file;
    fileNameLabel.textContent = file.name;
    submitButton.disabled = false;
  }

  fileInput.addEventListener("change", () => {
    setFile(fileInput.files?.[0] || null);
  });

  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    dropZone.classList.add("dragover");
  });
  dropZone.addEventListener("dragleave", () => {
    dropZone.classList.remove("dragover");
  });
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropZone.classList.remove("dragover");
    setFile(event.dataTransfer?.files?.[0] || null);
  });

  submitButton.addEventListener("click", async () => {
    if (!selectedFile || disposed) return;
    const file = selectedFile;
    setButtonBusy(submitButton, true);
    progress.show(`正在上传 ${file.name}…`);
    progress.update({ loaded: 0, total: file.size, percent: 0 });
    try {
      const result = await api.upload(
        `/api/charts/upload?name=${encodeURIComponent(file.name)}`,
        file,
        false,
        (state) => {
          if (disposed) return;
          if (state.percent >= 100) {
            progress.finish("上传完成，正在校验谱面…");
          } else {
            progress.update(state);
          }
        },
      );
      if (disposed) return;
      toast(
        result?.renamed
          ? `已上传为 ${result.name}。`
          : `已上传 ${result?.name || file.name}。`,
        "success",
      );
      fileInput.value = "";
      setFile(null);
    } catch (error) {
      if (!disposed) toast(error.message || "上传失败。", "error");
    } finally {
      if (!disposed) {
        progress.reset();
        setButtonBusy(submitButton, false);
        submitButton.disabled = !selectedFile;
      }
    }
  });

  gotoButton?.addEventListener("click", () => {
    ctx.navigate("charts");
  });

  return () => {
    disposed = true;
  };
}
