import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  confirmDialog,
  debounce,
  emptyState,
  errorBlock,
  escapeHtml,
  formatDate,
  initials,
  loadingBlock,
  roleClass,
  roleLabel,
  statusLabel,
  toast,
} from "../ui.js";

const ROLE_OPTIONS = ["user", "reviewer", "admin"];
const PER_PAGE = 20;

export async function renderUsers(root, ctx) {
  const { user } = ctx;

  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>用户管理</h2>
        </div>
        <div class="toolbar">
          <button class="md-button tonal" id="users-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
        </div>
      </div>

      <div class="table-card">
        <div class="card-head">
          <div>
            <h3>账户列表</h3>
            <p id="users-count">正在统计…</p>
          </div>
          <div class="toolbar">
            <form id="users-search-form" class="search-compact" role="search">
              ${icon("search", "small")}
              <input id="users-search" type="search" placeholder="搜索用户名或邮箱" autocomplete="off" />
              <button class="icon-button small" type="submit" aria-label="搜索">${icon("search", "small")}</button>
            </form>
            <select id="users-role-filter" class="scope-select" aria-label="按角色筛选">
              <option value="">全部角色</option>
              <option value="superadmin">超级管理员</option>
              <option value="admin">管理员</option>
              <option value="reviewer">审核员</option>
              <option value="user">普通用户</option>
            </select>
          </div>
        </div>
        <div id="users-table">${loadingBlock("正在加载用户…")}</div>
      </div>
    </section>
  `;

  const tableHost = root.querySelector("#users-table");
  const countLabel = root.querySelector("#users-count");
  const searchForm = root.querySelector("#users-search-form");
  const searchInput = root.querySelector("#users-search");
  const roleFilter = root.querySelector("#users-role-filter");
  const refreshButton = root.querySelector("#users-refresh");

  let page = 1;
  let totalPages = 1;
  let search = "";
  let role = "";
  let requestId = 0;
  let loading = false;
  let currentRows = [];

  async function load(showLoading = true) {
    const id = ++requestId;
    loading = true;
    if (showLoading) tableHost.innerHTML = loadingBlock("正在加载用户…");
    try {
      const params = new URLSearchParams({
        page: String(page),
        perPage: String(PER_PAGE),
      });
      if (search) params.set("search", search);
      if (role) params.set("role", role);

      const data = await api.get(`/api/admin/users?${params.toString()}`);
      if (id !== requestId) return;
      totalPages = Math.max(1, Math.ceil(data.total / data.perPage));
      if (page > totalPages) {
        page = totalPages;
        await load(false);
        return;
      }
      countLabel.textContent = `共 ${data.total} 个账户 · 第 ${data.page} / ${totalPages} 页`;
      currentRows = data.users;
      tableHost.innerHTML = renderTable(data, user);
    } catch (error) {
      if (id !== requestId) return;
      tableHost.innerHTML = errorBlock(error.message || "无法加载用户列表。");
      countLabel.textContent = "加载失败";
    } finally {
      loading = false;
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  async function changeRole(select, row) {
    const nextRole = select.value;
    const previousRole = select.dataset.current || row.role;
    if (nextRole === previousRole) return;

    const confirmed = await confirmDialog({
      title: "变更用户角色",
      message: `确定将 ${row.username} 的角色从「${roleLabel(
        previousRole,
      )}」变更为「${roleLabel(nextRole)}」吗？`,
      confirmLabel: "变更角色",
    });
    if (!confirmed) {
      select.value = previousRole;
      return;
    }

    select.disabled = true;
    try {
      await api.patch(
        `/api/superadmin/users/${encodeURIComponent(row.id)}/role`,
        { role: nextRole },
      );
      toast(`已将 ${row.username} 设为${roleLabel(nextRole)}。`, "success");
      await load(false);
    } catch (error) {
      select.value = previousRole;
      toast(error.message || "角色变更失败。", "error");
    } finally {
      select.disabled = false;
    }
  }

  async function changeStatus(checkbox, row) {
    const nextStatus = checkbox.checked ? "active" : "disabled";
    const previousStatus = row.status;
    if (nextStatus === previousStatus) return;

    const confirmed = await confirmDialog({
      title: nextStatus === "disabled" ? "禁用账户" : "启用账户",
      message:
        nextStatus === "disabled"
          ? `确定禁用 ${row.username} 吗？该账户会立即退出登录，且无法再次登录，直到被重新启用。`
          : `确定重新启用 ${row.username} 吗？`,
      confirmLabel: nextStatus === "disabled" ? "禁用账户" : "启用账户",
      danger: nextStatus === "disabled",
    });
    if (!confirmed) {
      checkbox.checked = previousStatus === "active";
      return;
    }

    checkbox.disabled = true;
    try {
      await api.patch(
        `/api/admin/users/${encodeURIComponent(row.id)}/status`,
        { status: nextStatus },
      );
      toast(
        `${row.username} 已${nextStatus === "disabled" ? "禁用" : "启用"}。`,
        "success",
      );
      await load(false);
    } catch (error) {
      checkbox.checked = previousStatus === "active";
      toast(error.message || "账户状态更新失败。", "error");
    } finally {
      checkbox.disabled = false;
    }
  }

  async function deleteUser(button, row) {
    const confirmed = await confirmDialog({
      title: "删除账户",
      message: `确定永久删除 ${row.username}（${row.email}）吗？该账户的会话、配置和邮件状态会一并删除，且无法恢复。`,
      confirmLabel: "永久删除",
      danger: true,
    });
    if (!confirmed) return;

    button.disabled = true;
    try {
      await api.delete(`/api/admin/users/${encodeURIComponent(row.id)}`);
      toast(`已删除账户 ${row.username}。`, "success");
      if (page > 1) page -= 1;
      await load(false);
    } catch (error) {
      toast(error.message || "删除账户失败。", "error");
    } finally {
      button.disabled = false;
    }
  }

  tableHost.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = findRow(target.dataset.id);
    if (!row) return;
    if (target.matches("select[data-action='role']")) {
      changeRole(target, row);
    } else if (target.matches("input[data-action='status']")) {
      changeStatus(target, row);
    }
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
    const row = findRow(target.dataset.id);
    if (!row) return;
    if (target.dataset.action === "delete") {
      event.preventDefault();
      deleteUser(target, row);
    }
  });

  function findRow(id) {
    if (!id) return null;
    return currentRows.find((row) => row.id === id) || null;
  }

  searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    search = searchInput.value.trim();
    page = 1;
    load(true);
  });

  const debouncedSearch = debounce(() => {
    search = searchInput.value.trim();
    page = 1;
    load(false);
  }, 360);
  searchInput.addEventListener("input", debouncedSearch);

  roleFilter.addEventListener("change", () => {
    role = roleFilter.value;
    page = 1;
    load(true);
  });

  refreshButton.addEventListener("click", () => {
    refreshButton.disabled = true;
    load(true);
  });

  await load(true);
}

function renderTable(data, actor) {
  if (!data.users.length) {
    return `
      ${emptyState("users", "没有匹配的账户", "")}
      ${renderPagination(data.page, Math.max(1, Math.ceil(data.total / data.perPage)))}
    `;
  }

  const rows = data.users
    .map((row) => {
      const manageable = canManage(actor, row);
      const canChangeRole = canChangeRoleFor(actor, row);
      const roleCell = canChangeRole
        ? `
          <select class="inline-select" data-action="role" data-id="${escapeHtml(
            row.id,
          )}" data-current="${escapeHtml(row.role)}" aria-label="修改 ${escapeHtml(
            row.username,
          )} 的角色">
            ${ROLE_OPTIONS.map(
              (role) =>
                `<option value="${role}"${role === row.role ? " selected" : ""}>${escapeHtml(
                  roleLabel(role),
                )}</option>`,
            ).join("")}
          </select>
        `
        : `<span class="chip ${roleClass(row.role)}">${escapeHtml(roleLabel(row.role))}</span>`;

      const statusCell = `
        <div class="toolbar" style="flex-wrap:nowrap;gap:8px">
          <span class="chip ${row.status === "disabled" ? "error" : "success"}">${escapeHtml(
            statusLabel(row.status),
          )}</span>
          ${
            manageable
              ? `<label class="switch" title="${
                  row.status === "active" ? "禁用账户" : "启用账户"
                }">
                  <input type="checkbox" data-action="status" data-id="${escapeHtml(
                    row.id,
                  )}" ${row.status === "active" ? "checked" : ""} aria-label="切换 ${escapeHtml(
                    row.username,
                  )} 的启用状态" />
                  <span class="switch-track"></span>
                </label>`
              : ""
          }
        </div>
      `;

      return `
        <tr>
          <td>
            <div class="user-cell">
              <span class="avatar">${escapeHtml(initials(row.username))}</span>
              <span class="user-copy">
                <strong>${escapeHtml(row.username)}</strong>
                <span>${escapeHtml(row.email)}</span>
              </span>
            </div>
          </td>
          <td>${roleCell}</td>
          <td>${statusCell}</td>
          <td class="mono col-created">${escapeHtml(formatDate(row.createdAt))}</td>
          <td class="actions-cell">
            <div class="action-group">
              ${
                manageable
                  ? `<button class="icon-button small danger" type="button" data-action="delete" data-id="${escapeHtml(
                      row.id,
                    )}" title="删除账户" aria-label="删除 ${escapeHtml(
                      row.username,
                    )}">${icon("delete", "small")}</button>`
                  : `<span class="chip outline">无操作权限</span>`
              }
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  return `
    <div class="table-wrap">
      <table class="data-table users-table">
        <thead>
          <tr>
            <th>用户</th>
            <th>角色</th>
            <th>状态</th>
            <th class="col-created">注册时间</th>
            <th class="actions-cell">操作</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    ${renderPagination(data.page, Math.max(1, Math.ceil(data.total / data.perPage)))}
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

function canManage(actor, row) {
  if (row.id === actor.id || row.role === "superadmin") return false;
  if (actor.role === "superadmin") return true;
  if (actor.role === "admin") return row.role === "user";
  return false;
}

function canChangeRoleFor(actor, row) {
  return (
    actor.role === "superadmin" &&
    row.id !== actor.id &&
    row.role !== "superadmin"
  );
}
