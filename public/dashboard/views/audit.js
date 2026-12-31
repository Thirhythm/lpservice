import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  debounce,
  emptyState,
  errorBlock,
  escapeHtml,
  formatDate,
  loadingBlock,
  roleClass,
  roleLabel,
} from "../ui.js";

const PER_PAGE = 50;
const ACTION_OPTIONS = [
  "auth.login",
  "auth.login_failed",
  "auth.logout",
  "user.role.set",
  "user.ban",
  "user.unban",
  "user.profile.update",
  "user.delete",
  "mail.create",
  "mail.update",
  "mail.delete",
  "cloud.rename",
  "cloud.move",
  "cloud.copy",
  "cloud.remove",
  "cloud.upload",
  "cloud.job.retry",
  "cloud.job.rollback",
  "service.mode.set",
];

export async function renderAudit(root) {
  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>审计日志</h2>
        </div>
        <div class="toolbar">
          <button class="md-button tonal" id="audit-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>

      <div class="table-card">
        <div class="card-head">
          <div>
            <h3>操作记录</h3>
            <p id="audit-count">正在统计…</p>
          </div>
          <div class="toolbar">
            <form id="audit-filter-form" class="search-compact" role="search">
              ${icon("search", "small")}
              <input id="audit-actor" type="search" placeholder="按操作者筛选" autocomplete="off" />
              <button class="icon-button small" type="submit" aria-label="筛选">${icon("search", "small")}</button>
            </form>
            <select id="audit-action-filter" class="scope-select" aria-label="按动作筛选">
              <option value="">全部动作</option>
              ${ACTION_OPTIONS.map(
                (action) => `<option value="${escapeHtml(action)}">${escapeHtml(action)}</option>`,
              ).join("")}
            </select>
            <select id="audit-outcome-filter" class="scope-select" aria-label="按结果筛选">
              <option value="">全部结果</option>
              <option value="success">成功</option>
              <option value="failure">失败</option>
            </select>
          </div>
        </div>
        <div id="audit-table">${loadingBlock("正在加载审计日志…")}</div>
      </div>
    </section>
  `;

  const tableHost = root.querySelector("#audit-table");
  const countLabel = root.querySelector("#audit-count");
  const filterForm = root.querySelector("#audit-filter-form");
  const actorInput = root.querySelector("#audit-actor");
  const actionFilter = root.querySelector("#audit-action-filter");
  const outcomeFilter = root.querySelector("#audit-outcome-filter");
  const refreshButton = root.querySelector("#audit-refresh");

  let page = 1;
  let totalPages = 1;
  let actor = "";
  let action = "";
  let outcome = "";
  let requestId = 0;

  async function load(showLoading = true) {
    const id = ++requestId;
    if (showLoading) tableHost.innerHTML = loadingBlock("正在加载审计日志…");
    try {
      const params = new URLSearchParams({
        page: String(page),
        perPage: String(PER_PAGE),
      });
      if (actor) params.set("actor", actor);
      if (action) params.set("action", action);
      if (outcome) params.set("outcome", outcome);

      const data = await api.get(`/api/superadmin/audit-logs?${params.toString()}`);
      if (id !== requestId) return;
      totalPages = Math.max(1, Math.ceil(data.total / data.perPage));
      if (page > totalPages) {
        page = totalPages;
        await load(false);
        return;
      }
      countLabel.textContent = `共 ${data.total} 条记录 · 第 ${data.page} / ${totalPages} 页`;
      tableHost.innerHTML = renderTable(data, page, totalPages);
    } catch (error) {
      if (id !== requestId) return;
      tableHost.innerHTML = errorBlock(error.message || "无法加载审计日志。");
      countLabel.textContent = "加载失败";
    } finally {
      if (id === requestId && refreshButton) refreshButton.disabled = false;
    }
  }

  tableHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action='page']") : null;
    if (!target) return;
    const next = Number(target.dataset.page);
    if (Number.isSafeInteger(next) && next >= 1 && next <= totalPages && next !== page) {
      page = next;
      load(true);
    }
  });

  filterForm.addEventListener("submit", (event) => {
    event.preventDefault();
    actor = actorInput.value.trim();
    page = 1;
    load(true);
  });

  const debouncedActor = debounce(() => {
    actor = actorInput.value.trim();
    page = 1;
    load(false);
  }, 360);
  actorInput.addEventListener("input", debouncedActor);

  actionFilter.addEventListener("change", () => {
    action = actionFilter.value;
    page = 1;
    load(true);
  });

  outcomeFilter.addEventListener("change", () => {
    outcome = outcomeFilter.value;
    page = 1;
    load(true);
  });

  refreshButton.addEventListener("click", () => {
    refreshButton.disabled = true;
    load(true);
  });

  await load(true);
}

function renderTable(data, page, totalPages) {
  if (!data.logs.length) {
    return `
      ${emptyState("shield", "没有匹配的审计记录", "")}
      ${renderPagination(page, totalPages)}
    `;
  }

  const rows = data.logs
    .map((log) => {
      const actorRole = log.actorRole
        ? `<span class="chip ${roleClass(log.actorRole)}">${escapeHtml(roleLabel(log.actorRole))}</span>`
        : "";
      const outcomeChip =
        log.outcome === "success"
          ? `<span class="chip success">成功</span>`
          : `<span class="chip error">失败</span>`;
      const target = log.targetType || log.targetId
        ? `${escapeHtml(log.targetType || "—")}:${escapeHtml(log.targetId || "—")}`
        : "—";

      return `
        <tr>
          <td class="mono">${escapeHtml(formatDate(log.createdAt))}</td>
          <td>
            <div class="user-cell">
              <span class="user-copy">
                <strong>${escapeHtml(log.actorUsername || "unknown")}</strong>
                ${actorRole}
              </span>
            </div>
          </td>
          <td>
            <div class="toolbar">
              <span class="mono">${escapeHtml(log.action)}</span>
              ${outcomeChip}
            </div>
          </td>
          <td class="mono">${target}</td>
          <td>${escapeHtml(log.detail || "—")}</td>
          <td class="mono">${escapeHtml(log.ip || "—")}</td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>操作者</th>
            <th>动作</th>
            <th>目标</th>
            <th>详情</th>
            <th>IP</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${renderPagination(page, totalPages)}
  `;
}

function renderPagination(page, totalPages) {
  return `
    <div class="pagination">
      <span class="page-info">第 ${page} / ${totalPages} 页</span>
      <button class="icon-button small" type="button" data-action="page" data-page="${
        page - 1
      }" ${page <= 1 ? "disabled" : ""} aria-label="上一页">${icon(
        "arrow_back",
        "small",
      )}</button>
      <button class="icon-button small" type="button" data-action="page" data-page="${
        page + 1
      }" ${page >= totalPages ? "disabled" : ""} aria-label="下一页">${icon(
        "chevron_right",
        "small",
      )}</button>
    </div>
  `;
}
