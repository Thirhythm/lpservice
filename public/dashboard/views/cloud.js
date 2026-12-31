import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  confirmDialog,
  createUploadProgress,
  emptyState,
  errorBlock,
  escapeHtml,
  formatBytes,
  formatDate,
  loadingBlock,
  openDialog,
  openMenu,
  safeUrl,
  toast,
} from "../ui.js";

const ADMIN_ROOT = "/";
const REVIEWER_ROOT = "/SongPackages";
const PER_PAGE = 100;
const JOB_POLL_INTERVAL_MS = 700;
const JOB_TYPE_LABELS = {
  rename: "重命名",
  move: "移动",
  copy: "复制",
  remove: "删除",
};

export async function renderCloud(root, ctx) {
  const { user } = ctx;
  const isAdmin = user.role === "admin" || user.role === "superadmin";
  const accessibleRoot = isAdmin ? ADMIN_ROOT : REVIEWER_ROOT;

  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>云资源管理</h2>
        </div>
        <div class="toolbar">
          ${
            isAdmin
              ? `<button class="md-button filled" id="cloud-upload" type="button">${icon(
                  "upload",
                )}<span class="button-label">上传文件</span></button>`
              : ""
          }
          <button class="md-button text" id="cloud-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>

      <div class="table-card cloud-card">
        <div class="cloud-toolbar">
          <nav id="cloud-breadcrumb" class="breadcrumb" aria-label="当前路径"></nav>
          <form id="cloud-search-form" class="search-compact" role="search">
            ${icon("search", "small")}
            <input id="cloud-search" type="search" placeholder="搜索文件或文件夹" autocomplete="off" />
            <button class="icon-button small" type="submit" aria-label="搜索">${icon(
              "search",
              "small",
            )}</button>
          </form>
          <select id="cloud-scope" class="scope-select" aria-label="搜索范围">
            <option value="folder">当前目录</option>
            <option value="recursive">递归搜索</option>
          </select>
        </div>
        <div id="cloud-banner"></div>
        <div id="cloud-job-banner"></div>
        <div id="cloud-table">${loadingBlock("正在读取云资源…")}</div>
        <div id="cloud-pagination"></div>
      </div>
    </section>
  `;

  const breadcrumbHost = root.querySelector("#cloud-breadcrumb");
  const bannerHost = root.querySelector("#cloud-banner");
  const jobBannerHost = root.querySelector("#cloud-job-banner");
  const tableHost = root.querySelector("#cloud-table");
  const paginationHost = root.querySelector("#cloud-pagination");
  const searchForm = root.querySelector("#cloud-search-form");
  const searchInput = root.querySelector("#cloud-search");
  const scopeSelect = root.querySelector("#cloud-scope");
  const refreshButton = root.querySelector("#cloud-refresh");
  const uploadButton = root.querySelector("#cloud-upload");

  let cwd = accessibleRoot;
  let page = 1;
  let cursor = null;
  let cursorStack = [];
  let nextCursor = null;
  let search = null;
  let currentEntries = [];
  let writable = true;
  let totalPages = 1;
  let requestId = 0;
  let disposed = false;
  let activeJob = null;
  let jobPollTimer = null;
  let jobPollToken = 0;

  function resetListPaging() {
    cursor = null;
    cursorStack = [];
    nextCursor = null;
  }

  function navigate(path) {
    cwd = path || accessibleRoot;
    page = 1;
    resetListPaging();
    search = null;
    searchInput.value = "";
    load(true);
  }

  async function load(showLoading = true, bypassCache = false) {
    const id = ++requestId;
    renderBreadcrumb();
    renderBanner();
    if (showLoading) tableHost.innerHTML = loadingBlock("正在读取云资源…");
    if (refreshButton) refreshButton.disabled = true;

    try {
      if (search) {
        const params = new URLSearchParams({
          parent: cwd,
          q: search.q,
          scope: search.scope,
          page: String(page),
          perPage: String(PER_PAGE),
        });
        const data = await api.get(`/api/admin/cloud/search?${params.toString()}`);
        if (id !== requestId) return;
        const pages = Math.max(1, Math.ceil(data.total / PER_PAGE));
        if (page > pages) {
          page = pages;
          await load(false);
          return;
        }
        currentEntries = data.files;
        totalPages = pages;
        renderSearchBanner(data.total);
        tableHost.innerHTML = renderTable(data.files, true);
        renderPagination(data.total);
      } else {
        const params = new URLSearchParams({
          path: cwd,
          perPage: String(PER_PAGE),
        });
        if (cursor) params.set("cursor", cursor);
        if (bypassCache) params.set("refresh", "true");
        const data = await api.get(`/api/admin/cloud/list?${params.toString()}`);
        if (id !== requestId) return;
        cwd = data.path || cwd;
        writable = data.write !== false;
        currentEntries = data.files;
        nextCursor = data.nextCursor || null;
        if (!currentEntries.length && cursor !== null && cursorStack.length > 0) {
          cursor = cursorStack.pop() ?? null;
          await load(false, bypassCache);
          return;
        }
        renderBreadcrumb();
        tableHost.innerHTML = renderTable(data.files, false);
        renderListPagination();
        if (!writable) {
          bannerHost.innerHTML = `
            <div class="search-banner">
              ${icon("warning", "small")}
              <span>当前目录只读。</span>
            </div>
          `;
        }
      }
    } catch (error) {
      if (id !== requestId) return;
      currentEntries = [];
      paginationHost.innerHTML = "";
      tableHost.innerHTML = errorBlock(error.message || "无法读取云资源。");
    } finally {
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  function renderBreadcrumb() {
    const segments = buildBreadcrumb(cwd, accessibleRoot);
    breadcrumbHost.innerHTML = segments
      .map((segment, index) => {
        const isLast = index === segments.length - 1;
        if (isLast) {
          return `<span class="breadcrumb-item current">${escapeHtml(segment.label)}</span>`;
        }
        return `<button class="breadcrumb-item" type="button" data-nav="${escapeHtml(
          segment.path,
        )}">${escapeHtml(segment.label)}</button><span class="breadcrumb-sep">${icon(
          "chevron_right",
          "small",
        )}</span>`;
      })
      .join("");
  }

  function renderBanner() {
    if (search) return;
    if (!writable) return;
    bannerHost.innerHTML = "";
  }

  function renderSearchBanner(total) {
    if (!search) {
      bannerHost.innerHTML = "";
      return;
    }
    bannerHost.innerHTML = `
      <div class="search-banner">
        ${icon("search", "small")}
        <span>正在搜索「${escapeHtml(search.q)}」 · ${
          search.scope === "recursive" ? "递归范围" : "当前目录"
        } · 共 ${escapeHtml(String(total))} 条结果</span>
        <span class="spacer"></span>
        <button class="md-button text compact" type="button" data-clear-search>清除搜索</button>
      </div>
    `;
  }

  function renderPagination(total) {
    const pages = Math.max(1, Math.ceil(total / PER_PAGE));
    totalPages = pages;
    if (pages <= 1) {
      paginationHost.innerHTML = "";
      return;
    }
    paginationHost.innerHTML = `
      <div class="pagination">
        <span class="page-info">第 ${page} / ${pages} 页 · 共 ${escapeHtml(
          String(total),
        )} 项</span>
        <button class="icon-button small" type="button" data-action="page" data-page="${
          page - 1
        }" ${page <= 1 ? "disabled" : ""} aria-label="上一页">${icon(
          "arrow_back",
          "small",
        )}</button>
        <button class="icon-button small" type="button" data-action="page" data-page="${
          page + 1
        }" ${page >= pages ? "disabled" : ""} aria-label="下一页">${icon(
          "chevron_right",
          "small",
        )}</button>
      </div>
    `;
  }

  function renderListPagination() {
    if (cursorStack.length === 0 && !nextCursor) {
      paginationHost.innerHTML = "";
      return;
    }
    paginationHost.innerHTML = `
      <div class="pagination">
        <span class="page-info">第 ${cursorStack.length + 1} 页</span>
        <button class="icon-button small" type="button" data-action="prev-page" ${
          cursorStack.length === 0 ? "disabled" : ""
        } aria-label="上一页">${icon("arrow_back", "small")}</button>
        <button class="icon-button small" type="button" data-action="next-page" ${
          nextCursor ? "" : "disabled"
        } aria-label="下一页">${icon("chevron_right", "small")}</button>
      </div>
    `;
  }

  function renderTable(entries, searchMode) {
    if (!entries.length) {
      return emptyState(
        searchMode ? "search" : "folder_open",
        searchMode ? "没有匹配的文件" : "这个目录是空的",
        "",
      );
    }

    const rows = entries
      .map((entry) => {
        const actions = buildEntryActions(entry);
        const nameContent = entry.isDir
          ? `<button type="button" data-action="open" data-path="${escapeHtml(
              entry.path,
            )}">${escapeHtml(entry.name)}</button>`
          : entry.url
            ? `<button type="button" data-action="download" data-path="${escapeHtml(
                entry.path,
              )}">${escapeHtml(entry.name)}</button>`
            : `<span class="file-label">${escapeHtml(entry.name)}</span>`;

        return `
          <tr>
            <td>
              <div class="file-name">
                <span class="file-icon ${entry.isDir ? "folder" : ""}">${icon(
                  entry.isDir ? "folder" : "file",
                )}</span>
                <span class="file-copy">
                  ${nameContent}
                  ${
                    searchMode
                      ? `<span class="file-path">${escapeHtml(entry.path)}</span>`
                      : ""
                  }
                </span>
              </div>
            </td>
            <td class="col-size">${entry.isDir ? "—" : escapeHtml(formatBytes(entry.size))}</td>
            <td class="col-modified">${escapeHtml(formatDate(entry.modified))}</td>
            <td class="actions-cell col-actions">
              <div class="action-group">${
                actions.length > 0
                  ? `<button class="icon-button small" type="button" data-action="menu" data-path="${escapeHtml(
                      entry.path,
                    )}" title="更多操作" aria-label="${escapeHtml(
                      entry.name,
                    )} 的更多操作">${icon("more_vert", "small")}</button>`
                  : `<span class="chip outline">无操作</span>`
              }</div>
            </td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="table-wrap">
        <table class="data-table cloud-table">
          <thead>
            <tr>
              <th>名称</th>
              <th class="col-size">大小</th>
              <th class="col-modified">修改时间</th>
              <th class="actions-cell col-actions">操作</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function buildEntryActions(entry) {
    const actions = [];
    if (!entry.isDir && entry.url) {
      actions.push({
        label: "下载",
        icon: "download",
        onClick: () => {
          const url = safeUrl(entry.url);
          if (url) window.open(url, "_blank", "noopener,noreferrer");
          else toast("该文件没有可用的下载链接。", "error");
        },
      });
    }
    const mutate = writable && (isAdmin || !entry.isDir);
    if (mutate) {
      actions.push({
        label: "重命名",
        icon: "edit",
        onClick: () => openRenameDialog(entry),
      });
      actions.push({
        label: "移动",
        icon: "move",
        onClick: () => openTransferDialog(entry, "move"),
      });
      if (isAdmin) {
        actions.push({
          label: "复制",
          icon: "copy",
          onClick: () => openTransferDialog(entry, "copy"),
        });
      }
      actions.push({
        label: "删除",
        icon: "delete",
        danger: true,
        onClick: () => deleteEntry(entry),
      });
    }
    return actions;
  }

  function findEntry(path) {
    return currentEntries.find((entry) => entry.path === path) || null;
  }

  async function openRenameDialog(entry) {
    const dialog = openDialog({
      title: "重命名",
      body: `
        <div class="form-stack">
          <label class="text-field">
            <span class="text-field-label">新名称</span>
            <input id="rename-value" type="text" maxlength="255" autofocus value="${escapeHtml(
              entry.name,
            )}" />
          </label>
          <p class="form-hint">原路径：${escapeHtml(entry.path)}</p>
        </div>
      `,
      actions: [
        { label: "取消" },
        {
          label: "保存",
          variant: "filled",
          onClick: async (openDialogElement) => {
            const input = openDialogElement.querySelector("#rename-value");
            const name = input?.value.trim() || "";
            if (!name || name === entry.name) {
              toast("请输入新的名称。", "error");
              input?.focus();
              return false;
            }
            const result = await api.post("/api/admin/cloud/rename", {
              path: entry.path,
              name,
            });
            if (!disposed) beginJob(result.job);
          },
        },
      ],
    });
    dialog.querySelector("#rename-value")?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        dialog.querySelector(".dialog-actions .md-button.filled")?.click();
      }
    });
  }

  async function deleteEntry(entry) {
    const confirmed = await confirmDialog({
      title: entry.isDir ? "删除文件夹" : "删除文件",
      message: `确定永久删除「${entry.name}」吗？该操作不会进入回收站，且无法撤销。`,
      confirmLabel: "永久删除",
      danger: true,
    });
    if (!confirmed) return;

    try {
      const result = await api.post("/api/admin/cloud/remove", {
        dir: getParent(entry.path),
        names: [entry.name],
      });
      if (!disposed) beginJob(result.job);
    } catch (error) {
      toast(error.message || "删除失败。", "error");
    }
  }

  function openTransferDialog(entry, kind) {
    const srcDir = getParent(entry.path);
    let dialog = null;
    const picker = createPicker(cwd, accessibleRoot, () => {
      dialog?.querySelector(".dialog-actions .md-button.filled")?.click();
    });

    dialog = openDialog({
      title:
        kind === "move"
          ? entry.isDir
            ? "移动文件夹"
            : "移动文件"
          : entry.isDir
            ? "复制文件夹"
            : "复制文件",
      body: picker.element,
      actions: [
        { label: "取消" },
        {
          label: kind === "move" ? "移动到这里" : "复制到这里",
          variant: "filled",
          onClick: async () => {
            const dstDir = picker.getPath();
            if (dstDir === srcDir) {
              toast("目标目录不能与源目录相同。", "error");
              return false;
            }
            const result = await api.post(
              kind === "move" ? "/api/admin/cloud/move" : "/api/admin/cloud/copy",
              { srcDir, dstDir, names: [entry.name] },
            );
            if (!disposed) beginJob(result.job);
          },
        },
      ],
    });

    picker.load(cwd);
  }

  function createPicker(initialPath, rootPath, onConfirm) {
    const wrapper = document.createElement("div");
    wrapper.className = "picker";
    wrapper.innerHTML = `
      <div class="picker-bar">
        <button class="icon-button small" type="button" data-picker-up aria-label="上一级">${icon(
          "arrow_back",
          "small",
        )}</button>
        <span class="picker-path"></span>
        <button class="md-button text compact" type="button" data-picker-select>选择当前目录</button>
      </div>
      <div class="picker-list"></div>
    `;
    const pathLabel = wrapper.querySelector(".picker-path");
    const list = wrapper.querySelector(".picker-list");
    const upButton = wrapper.querySelector("[data-picker-up]");
    const selectButton = wrapper.querySelector("[data-picker-select]");
    let currentPath = initialPath;
    let loadId = 0;

    function setPath(path) {
      currentPath = path;
      pathLabel.textContent = path;
      upButton.disabled = path === rootPath;
    }

    async function load(path) {
      const id = ++loadId;
      setPath(path);
      list.innerHTML = loadingBlock("正在读取目录…");
      try {
        const data = await api.get(
          `/api/admin/cloud/dirs?path=${encodeURIComponent(path)}`,
        );
        if (id !== loadId) return;
        if (!data.dirs.length) {
          list.innerHTML = `<div class="picker-empty">这里没有子目录</div>`;
          return;
        }
        list.innerHTML = data.dirs
          .map(
            (dir) =>
              `<button class="picker-item" type="button" data-picker-path="${escapeHtml(
                dir.path,
              )}">${icon("folder")}<span>${escapeHtml(dir.name)}</span></button>`,
          )
          .join("");
      } catch (error) {
        if (id !== loadId) return;
        list.innerHTML = `<div class="picker-empty">${escapeHtml(
          error.message || "目录读取失败。",
        )}</div>`;
      }
    }

    upButton.addEventListener("click", () => {
      const parent = getParent(currentPath);
      if (currentPath !== rootPath) load(parent);
    });

    selectButton?.addEventListener("click", () => {
      if (typeof onConfirm === "function") onConfirm(currentPath);
    });

    list.addEventListener("click", (event) => {
      const target = event.target instanceof Element ? event.target.closest("[data-picker-path]") : null;
      if (!target) return;
      load(target.dataset.pickerPath);
    });

    return {
      element: wrapper,
      load,
      getPath: () => currentPath,
    };
  }

  function openUploadDialog() {
    const progress = createUploadProgress();
    openDialog({
      title: "上传文件",
      body: `
        <div class="form-stack">
          <label class="text-field">
            <span class="text-field-label">选择文件</span>
            <input id="upload-file" type="file" autofocus />
          </label>
          <label class="checkbox-row">
            <input id="upload-overwrite" type="checkbox" />
            <span>覆盖同名文件</span>
          </label>
          <div data-upload-progress></div>
          <p class="form-hint">上传到 ${escapeHtml(cwd)}</p>
        </div>
      `,
      actions: [
        { label: "取消" },
        {
          label: "开始上传",
          variant: "filled",
          onClick: async (openDialogElement) => {
            const input = openDialogElement.querySelector("#upload-file");
            const overwriteInput = openDialogElement.querySelector("#upload-overwrite");
            const file = input?.files?.[0];
            if (!file) {
              toast("请选择一个文件。", "error");
              return false;
            }
            const host = openDialogElement.querySelector("[data-upload-progress]");
            if (host && !progress.element.isConnected) host.appendChild(progress.element);
            progress.show(`正在上传 ${file.name}…`);
            progress.update({ loaded: 0, total: file.size, percent: 0 });

            const targetPath = joinPath(cwd, file.name);
            try {
              await api.upload(
                `/api/admin/cloud/upload?path=${encodeURIComponent(targetPath)}`,
                file,
                Boolean(overwriteInput?.checked),
                (state) => {
                  if (!openDialogElement.open) return;
                  if (state.percent >= 100) {
                    progress.finish("上传完成，正在写入云存储…");
                  } else {
                    progress.update(state);
                  }
                },
              );
            } catch (error) {
              progress.reset();
              throw error;
            }
            toast(`已上传 ${file.name}。`, "success");
            await load(false);
          },
        },
      ],
    });
  }

  searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const q = searchInput.value.trim();
    if (!q) {
      search = null;
      page = 1;
      resetListPaging();
      load(true);
      return;
    }
    search = { q, scope: scopeSelect.value === "recursive" ? "recursive" : "folder" };
    page = 1;
    resetListPaging();
    load(true);
  });

  scopeSelect.addEventListener("change", () => {
    if (!search) return;
    search = {
      q: search.q,
      scope: scopeSelect.value === "recursive" ? "recursive" : "folder",
    };
    page = 1;
    load(true);
  });

  breadcrumbHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-nav]") : null;
    if (!target) return;
    navigate(target.dataset.nav);
  });

  bannerHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-clear-search]") : null;
    if (!target) return;
    search = null;
    searchInput.value = "";
    page = 1;
    resetListPaging();
    load(true);
  });

  tableHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    if (target.dataset.action === "page") {
      const next = Number(target.dataset.page);
      if (Number.isSafeInteger(next) && next >= 1 && next <= totalPages) {
        page = next;
        load(true);
      }
      return;
    }

    const entry = findEntry(target.dataset.path);
    if (!entry) return;
    switch (target.dataset.action) {
      case "open":
        navigate(entry.path);
        break;
      case "menu": {
        const actions = buildEntryActions(entry);
        if (actions.length > 0) openMenu(target, actions);
        break;
      }
      case "download": {
        const url = safeUrl(entry.url);
        if (url) window.open(url, "_blank", "noopener,noreferrer");
        else toast("该文件没有可用的下载链接。", "error");
        break;
      }
      case "rename":
        openRenameDialog(entry);
        break;
      case "move":
        openTransferDialog(entry, "move");
        break;
      case "copy":
        openTransferDialog(entry, "copy");
        break;
      case "delete":
        deleteEntry(entry);
        break;
      default:
        break;
    }
  });

  paginationHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === "prev-page") {
      if (cursorStack.length === 0) return;
      cursor = cursorStack.pop() ?? null;
      load(true);
      return;
    }
    if (action === "next-page") {
      if (!nextCursor) return;
      cursorStack.push(cursor);
      cursor = nextCursor;
      load(true);
      return;
    }
    if (action === "page") {
      const next = Number(target.dataset.page);
      if (Number.isSafeInteger(next) && next >= 1 && next <= totalPages) {
        page = next;
        load(true);
      }
    }
  });

  if (uploadButton) {
    uploadButton.addEventListener("click", openUploadDialog);
  }
  refreshButton.addEventListener("click", () => {
    if (search) {
      load(true);
      return;
    }
    resetListPaging();
    load(true, true);
  });

  function jobTypeLabel(job) {
    return JOB_TYPE_LABELS[job.type] || job.type;
  }

  function isJobPending(job) {
    return job.status === "pending" || job.status === "running";
  }

  function stopJobTimer() {
    if (jobPollTimer !== null) {
      window.clearTimeout(jobPollTimer);
      jobPollTimer = null;
    }
  }

  function renderJobBanner() {
    const job = activeJob;
    if (!job) {
      jobBannerHost.innerHTML = "";
      return;
    }
    const label = escapeHtml(jobTypeLabel(job));
    const progress = `${job.processed ?? 0}/${job.total ?? 0}`;
    if (isJobPending(job)) {
      jobBannerHost.innerHTML = `
        <div class="search-banner">
          <span class="spinner"></span>
          <span>${label}任务${job.status === "pending" ? "排队中" : "执行中"} · ${escapeHtml(
            progress,
          )}</span>
        </div>
      `;
      return;
    }
    if (job.status === "failed") {
      const canRollback = job.type !== "remove";
      jobBannerHost.innerHTML = `
        <div class="search-banner job-failed">
          ${icon("warning", "small")}
          <span>${label}任务失败（${escapeHtml(progress)}）：${escapeHtml(
            job.error || "未知错误",
          )}</span>
          ${job.summary ? `<span>${escapeHtml(job.summary)}</span>` : ""}
          <span class="spacer"></span>
          <button class="md-button text compact" type="button" data-job-action="retry">重试</button>
          ${
            canRollback
              ? `<button class="md-button text compact" type="button" data-job-action="rollback">回滚</button>`
              : ""
          }
          <button class="icon-button small" type="button" data-job-action="dismiss" aria-label="关闭">${icon(
            "close",
            "small",
          )}</button>
        </div>
      `;
      return;
    }
    if (job.status === "rolled_back") {
      jobBannerHost.innerHTML = `
        <div class="search-banner">
          ${icon("info", "small")}
          <span>${label}任务已回滚${job.summary ? `：${escapeHtml(job.summary)}` : ""}</span>
          <span class="spacer"></span>
          <button class="icon-button small" type="button" data-job-action="dismiss" aria-label="关闭">${icon(
            "close",
            "small",
          )}</button>
        </div>
      `;
      return;
    }
    jobBannerHost.innerHTML = "";
  }

  function scheduleJobPoll(token, id, delay = JOB_POLL_INTERVAL_MS) {
    stopJobTimer();
    jobPollTimer = window.setTimeout(() => {
      void pollJob(token, id);
    }, delay);
  }

  function beginJob(job) {
    if (!job) return;
    activeJob = job;
    jobPollToken += 1;
    const token = jobPollToken;
    stopJobTimer();
    renderJobBanner();
    if (isJobPending(job)) {
      scheduleJobPoll(token, job.id);
    }
  }

  async function pollJob(token, id) {
    if (disposed || token !== jobPollToken) return;
    try {
      const data = await api.get(`/api/admin/cloud/jobs/${encodeURIComponent(id)}`);
      if (disposed || token !== jobPollToken) return;
      const job = data.job;
      activeJob = job;
      renderJobBanner();
      if (isJobPending(job)) {
        scheduleJobPoll(token, id);
        return;
      }
      if (job.status === "completed") {
        toast(`${jobTypeLabel(job)}完成。`, "success");
        activeJob = null;
        renderJobBanner();
        resetListPaging();
        await load(false);
      }
    } catch (error) {
      if (disposed || token !== jobPollToken) return;
      scheduleJobPoll(token, id, 1500);
    }
  }

  async function runJobCommand(action) {
    if (!activeJob) return;
    const job = activeJob;
    try {
      const data = await api.post(
        `/api/admin/cloud/jobs/${encodeURIComponent(job.id)}/${action}`,
        {},
      );
      if (disposed) return;
      if (action === "rollback") {
        activeJob = data.job;
        jobPollToken += 1;
        stopJobTimer();
        renderJobBanner();
        if (data.job.status === "rolled_back") toast("已回滚。", "success");
        return;
      }
      beginJob(data.job);
    } catch (error) {
      if (disposed) return;
      toast(error.message || "任务操作失败。", "error");
    }
  }

  jobBannerHost.addEventListener("click", (event) => {
    const target =
      event.target instanceof Element ? event.target.closest("[data-job-action]") : null;
    if (!target || !activeJob) return;
    const action = target.dataset.jobAction;
    if (action === "dismiss") {
      jobPollToken += 1;
      stopJobTimer();
      activeJob = null;
      renderJobBanner();
      return;
    }
    if (action === "retry" || action === "rollback") {
      void runJobCommand(action);
    }
  });

  await load(true);

  return () => {
    disposed = true;
    jobPollToken += 1;
    stopJobTimer();
    activeJob = null;
  };
}

function buildBreadcrumb(currentPath, rootPath) {
  if (currentPath === rootPath) {
    return [{ label: rootPath === "/" ? "根目录" : rootPath.split("/").filter(Boolean)[0], path: rootPath }];
  }

  const segments = [];
  if (rootPath === "/") {
    segments.push({ label: "根目录", path: "/" });
  }
  const rootParts = rootPath.split("/").filter(Boolean);
  const currentParts = currentPath.split("/").filter(Boolean);
  const relativeParts = currentParts.slice(rootParts.length);

  if (rootPath !== "/") {
    segments.push({ label: rootParts[rootParts.length - 1] || rootPath, path: rootPath });
  }

  let path = rootPath === "/" ? "" : rootPath;
  for (const part of relativeParts) {
    path = `${path}/${part}`;
    segments.push({ label: part, path });
  }
  return segments;
}

function getParent(path) {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function joinPath(directory, name) {
  const base = directory === "/" ? "" : directory.replace(/\/+$/, "");
  return `${base}/${name}`;
}
