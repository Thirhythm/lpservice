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
  openDialog,
  roleClass,
  roleLabel,
  toast,
} from "../ui.js";

const ROLE_OPTIONS = ["user", "reviewer", "admin", "superadmin"];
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

  async function banUser(button, row) {
    const choice = await promptBanDuration(row);
    if (!choice) return;

    button.disabled = true;
    try {
      await api.patch(`/api/admin/users/${encodeURIComponent(row.id)}/ban`, {
        durationDays: choice.days,
      });
      toast(
        choice.days === null
          ? `已永久封禁 ${row.username}。`
          : `已封禁 ${row.username} ${choice.days} 天。`,
        "success",
      );
      await load(false);
    } catch (error) {
      toast(error.message || "封禁失败。", "error");
    } finally {
      button.disabled = false;
    }
  }

  async function unbanUser(button, row) {
    const confirmed = await confirmDialog({
      title: "解除封禁",
      message: `确定解除 ${row.username} 的封禁吗？解除后该账户可立即登录。`,
      confirmLabel: "解除封禁",
    });
    if (!confirmed) return;

    button.disabled = true;
    try {
      await api.patch(`/api/admin/users/${encodeURIComponent(row.id)}/unban`);
      toast(`已解除 ${row.username} 的封禁。`, "success");
      await load(false);
    } catch (error) {
      toast(error.message || "解除封禁失败。", "error");
    } finally {
      button.disabled = false;
    }
  }

  function openEditUser(row) {
    openDialog({
      title: "更改用户信息",
      body: `
        <form id="user-edit-form" class="form-stack">
          <label class="text-field">
            <span class="text-field-label">用户名</span>
            <input id="user-edit-username" type="text" maxlength="32" autofocus value="${escapeHtml(
              row.username,
            )}" />
          </label>
          <label class="text-field">
            <span class="text-field-label">邮箱</span>
            <input id="user-edit-email" type="email" maxlength="254" value="${escapeHtml(
              row.email,
            )}" />
          </label>
          <label class="text-field">
            <span class="text-field-label">新密码</span>
            <input id="user-edit-password" type="password" maxlength="256" autocomplete="new-password" placeholder="留空则不修改" />
          </label>
          <p class="form-hint">修改密码后，该用户的登录会话将全部失效。</p>
        </form>
      `,
      actions: [
        { label: "取消" },
        {
          label: "保存",
          variant: "filled",
          onClick: async (dialogElement) => {
            const username = dialogElement.querySelector("#user-edit-username").value.trim();
            const email = dialogElement.querySelector("#user-edit-email").value.trim();
            const password = dialogElement.querySelector("#user-edit-password").value;

            if (!username || !email) {
              toast("用户名和邮箱不能为空。", "error");
              return false;
            }

            const payload = {};
            if (username !== row.username) payload.username = username;
            if (email !== row.email) payload.email = email;
            if (password) payload.password = password;
            if (Object.keys(payload).length === 0) {
              toast("没有需要保存的更改。", "error");
              return false;
            }

            await api.patch(
              `/api/admin/users/${encodeURIComponent(row.id)}/profile`,
              payload,
            );
            toast(`已更新 ${username} 的账户信息。`, "success");
            await load(false);
          },
        },
      ],
    });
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
    event.preventDefault();
    if (target.dataset.action === "ban") {
      banUser(target, row);
    } else if (target.dataset.action === "unban") {
      unbanUser(target, row);
    } else if (target.dataset.action === "edit") {
      openEditUser(row);
    } else if (target.dataset.action === "delete") {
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

      const banned = row.status === "disabled";
      const statusCell = `
        <div class="toolbar" style="flex-wrap:nowrap;gap:8px">
          <span class="chip ${banned ? "error" : "success"}" title="${escapeHtml(
            banned ? banTitle(row) : "账户正常",
          )}">${banned ? "已封禁" : "正常"}</span>
          ${banned ? `<span class="field-note">${escapeHtml(banSummary(row))}</span>` : ""}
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
                  ? `
                    <button class="icon-button small" type="button" data-action="${
                      banned ? "unban" : "ban"
                    }" data-id="${escapeHtml(row.id)}" title="${
                      banned ? "解除封禁" : "封禁账户"
                    }" aria-label="${banned ? "解除封禁" : "封禁"} ${escapeHtml(
                      row.username,
                    )}">${icon(banned ? "lock_open" : "block", "small")}</button>
                    <button class="icon-button small" type="button" data-action="edit" data-id="${escapeHtml(
                      row.id,
                    )}" title="更改用户信息" aria-label="更改 ${escapeHtml(
                      row.username,
                    )} 的账户信息">${icon("edit", "small")}</button>
                    <button class="icon-button small danger" type="button" data-action="delete" data-id="${escapeHtml(
                      row.id,
                    )}" title="删除账户" aria-label="删除 ${escapeHtml(
                      row.username,
                    )}">${icon("delete", "small")}</button>
                  `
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

function banTitle(row) {
  return row.bannedUntil ? `封禁至 ${formatDate(row.bannedUntil)}` : "永久封禁";
}

function banSummary(row) {
  if (!row.bannedUntil) return "永久";
  const remaining = Date.parse(row.bannedUntil) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return "即将解除";
  return `剩余 ${Math.ceil(remaining / 86_400_000)} 天`;
}

function promptBanDuration(row) {
  return new Promise((resolve) => {
    let settled = false;
    const dialog = openDialog({
      title: `封禁 ${row.username}`,
      narrow: true,
      body: `
        <div class="form-stack">
          <label class="text-field">
            <span class="text-field-label">封禁时长</span>
            <select id="ban-duration">
              <option value="1">1 天</option>
              <option value="7">7 天</option>
              <option value="30">30 天</option>
              <option value="permanent">永久封禁</option>
              <option value="custom">自定义天数</option>
            </select>
          </label>
          <label class="text-field" id="ban-custom-field" hidden>
            <span class="text-field-label">自定义天数</span>
            <input id="ban-custom-days" type="number" min="1" max="36500" step="1" value="3" />
          </label>
          <p class="form-hint">封禁后该账户会立即退出登录；临时封禁到期后自动解除，永久封禁需手动解除。</p>
        </div>
      `,
      actions: [
        {
          label: "取消",
          onClick: () => {
            settled = true;
            resolve(null);
          },
        },
        {
          label: "封禁",
          variant: "danger",
          onClick: () => {
            const select = dialog.querySelector("#ban-duration");
            if (select.value === "permanent") {
              settled = true;
              resolve({ days: null });
              return;
            }
            const days =
              select.value === "custom"
                ? Number(dialog.querySelector("#ban-custom-days").value)
                : Number(select.value);
            if (!Number.isSafeInteger(days) || days < 1 || days > 36500) {
              toast("封禁天数需为 1-36500 之间的整数。", "error");
              return false;
            }
            settled = true;
            resolve({ days });
          },
        },
      ],
      onClose: () => {
        if (!settled) resolve(null);
      },
    });

    const select = dialog.querySelector("#ban-duration");
    const customField = dialog.querySelector("#ban-custom-field");
    select.addEventListener("change", () => {
      customField.hidden = select.value !== "custom";
      if (select.value === "custom") {
        dialog.querySelector("#ban-custom-days").focus();
      }
    });
  });
}

function canManage(actor, row) {
  if (row.id === actor.id || row.role === "superadmin") return false;
  if (actor.role === "superadmin") return true;
  if (actor.role === "admin") return row.role === "user";
  return false;
}

function canChangeRoleFor(actor, row) {
  return actor.role === "superadmin" && row.id !== actor.id;
}
