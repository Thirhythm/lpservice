import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  confirmDialog,
  emptyState,
  errorBlock,
  escapeHtml,
  formatDate,
  loadingBlock,
  openDialog,
  toast,
} from "../ui.js";

export async function renderMails(root, ctx) {
  const { user } = ctx;

  root.innerHTML = `
    <section class="page">
      <div class="page-head">
        <div>
          <h2>邮件管理</h2>
        </div>
        <div class="toolbar">
          <button class="md-button text" id="mails-refresh" type="button">
            ${icon("refresh")}<span class="button-label">刷新</span>
          </button>
          <button class="md-button filled" id="mails-compose" type="button">
            ${icon("add")}<span class="button-label">发布邮件</span>
          </button>
        </div>
      </div>
      <div id="mails-list">${loadingBlock("正在加载邮件…")}</div>
    </section>
  `;

  const listHost = root.querySelector("#mails-list");
  const refreshButton = root.querySelector("#mails-refresh");
  const composeButton = root.querySelector("#mails-compose");

  let mails = [];
  let requestId = 0;

  async function load(showLoading = true) {
    const id = ++requestId;
    if (showLoading) listHost.innerHTML = loadingBlock("正在加载邮件…");
    if (refreshButton) refreshButton.disabled = true;
    try {
      const data = await api.get("/api/admin/mails");
      if (id !== requestId) return;
      mails = data.mails;
      listHost.innerHTML = renderMailList(mails);
    } catch (error) {
      if (id !== requestId) return;
      listHost.innerHTML = errorBlock(error.message || "无法加载邮件列表。");
    } finally {
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  function findMail(id) {
    return mails.find((mail) => mail.id === id) || null;
  }

  composeButton.addEventListener("click", () => openComposeDialog(user, load));
  refreshButton.addEventListener("click", () => load(true));

  listHost.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    const mail = findMail(target.dataset.id);
    if (!mail) return;
    if (target.dataset.action === "edit") {
      openEditDialog(mail, load);
    } else if (target.dataset.action === "delete") {
      deleteMail(mail, load);
    }
  });

  await load(true);
}

function renderMailList(mails) {
  if (!mails.length) {
    return emptyState("mail", "还没有可管理的邮件", "");
  }

  return `<div class="mail-list">${mails
    .map((mail) => {
      const audience =
        mail.audience === "users"
          ? `${mail.recipients.length} 位指定用户`
          : "全部用户";
      return `
        <article class="mail-card${mail.pinned ? " pinned" : ""}">
          <div class="mail-head">
            <div class="mail-title-wrap">
              <h3 class="mail-title">${escapeHtml(mail.title)}</h3>
              <span class="mail-sender">发件人 · ${escapeHtml(mail.sender)}</span>
            </div>
            <div class="mail-chips">
              ${mail.pinned ? `<span class="chip primary">${icon("check", "small")}置顶</span>` : ""}
              <span class="chip outline">${escapeHtml(audience)}</span>
            </div>
          </div>
          <div class="mail-meta">
            <span>发布 ${escapeHtml(formatDate(mail.createdAt))}</span>
            <span>失效 ${escapeHtml(formatDate(mail.expiresAt))}</span>
          </div>
          <div class="mail-content">${escapeHtml(mail.content)}</div>
          <div class="mail-actions">
            <button class="icon-button small" type="button" data-action="edit" data-id="${escapeHtml(
              mail.id,
            )}" title="编辑邮件" aria-label="编辑 ${escapeHtml(mail.title)}">${icon(
              "edit",
              "small",
            )}</button>
            <button class="icon-button small danger" type="button" data-action="delete" data-id="${escapeHtml(
              mail.id,
            )}" title="删除邮件" aria-label="删除 ${escapeHtml(mail.title)}">${icon(
              "delete",
              "small",
            )}</button>
          </div>
        </article>
      `;
    })
    .join("")}</div>`;
}

function openComposeDialog(user, reload) {
  const dialog = openDialog({
    title: "发布站内邮件",
    body: `
      <form id="mail-form" class="form-stack">
        <label class="text-field">
          <span class="text-field-label">标题</span>
          <input id="mail-title" type="text" maxlength="120" autofocus />
        </label>
        <div class="form-grid">
          <label class="text-field">
            <span class="text-field-label">发件人</span>
            <input id="mail-sender" type="text" maxlength="64" value="${escapeHtml(
              user.username,
            )}" />
          </label>
          <label class="text-field">
            <span class="text-field-label">有效期（天）</span>
            <input id="mail-ttl" type="number" min="1" max="30" step="1" value="30" />
          </label>
        </div>
        <label class="text-field">
          <span class="text-field-label">正文</span>
          <textarea id="mail-content" maxlength="65536"></textarea>
        </label>
        <label class="switch">
          <input id="mail-pinned" type="checkbox" />
          <span class="switch-track"></span>
          <span>置顶邮件</span>
        </label>
        <label class="text-field">
          <span class="text-field-label">发布对象</span>
          <select id="mail-audience">
            <option value="all">全部用户</option>
            <option value="users">指定用户</option>
          </select>
        </label>
        <div id="mail-recipients-wrap" class="form-stack" hidden>
          <label class="text-field">
            <span class="text-field-label">收件人</span>
            <textarea id="mail-recipients" placeholder="每行一个用户名或邮箱，最多 500 个"></textarea>
          </label>
        </div>
      </form>
    `,
    actions: [
      { label: "取消" },
      {
        label: "发布",
        variant: "filled",
        onClick: async (dialogElement) => {
          const payload = readComposePayload(dialogElement, true);
          if (!payload) return false;
          await api.post("/api/admin/mails", payload);
          toast("邮件已发布。", "success");
          await reload(false);
        },
      },
    ],
  });

  const audienceSelect = dialog.querySelector("#mail-audience");
  const recipientsWrap = dialog.querySelector("#mail-recipients-wrap");
  audienceSelect?.addEventListener("change", () => {
    if (!recipientsWrap) return;
    recipientsWrap.hidden = audienceSelect.value !== "users";
  });
}

function openEditDialog(mail, reload) {
  openDialog({
    title: "编辑站内邮件",
    body: `
      <form id="mail-form" class="form-stack">
        <label class="text-field">
          <span class="text-field-label">标题</span>
          <input id="mail-title" type="text" maxlength="120" autofocus value="${escapeHtml(
            mail.title,
          )}" />
        </label>
        <label class="text-field">
          <span class="text-field-label">发件人</span>
          <input id="mail-sender" type="text" maxlength="64" value="${escapeHtml(
            mail.sender,
          )}" />
        </label>
        <label class="text-field">
          <span class="text-field-label">正文</span>
          <textarea id="mail-content" maxlength="65536">${escapeHtml(mail.content)}</textarea>
        </label>
        <label class="switch">
          <input id="mail-pinned" type="checkbox" ${mail.pinned ? "checked" : ""} />
          <span class="switch-track"></span>
          <span>置顶邮件</span>
        </label>
        <div class="service-banner">
          ${icon("info", "small")}
          <span>发布对象与有效期不可修改。${
            mail.audience === "users"
              ? `${mail.recipients.length} 位指定用户`
              : "全部用户"
          } · ${escapeHtml(formatDate(mail.expiresAt))}</span>
        </div>
      </form>
    `,
    actions: [
      { label: "取消" },
      {
        label: "保存修改",
        variant: "filled",
        onClick: async (dialogElement) => {
          const payload = readComposePayload(dialogElement, false);
          if (!payload) return false;
          await api.patch(`/api/admin/mails/${encodeURIComponent(mail.id)}`, {
            title: payload.title,
            sender: payload.sender,
            content: payload.content,
            pinned: payload.pinned,
          });
          toast("邮件已更新。", "success");
          await reload(false);
        },
      },
    ],
  });
}

async function deleteMail(mail, reload) {
  const confirmed = await confirmDialog({
    title: "删除邮件",
    message: `确定删除「${mail.title}」吗？所有账户的邮件列表会立即移除该邮件，且无法恢复。`,
    confirmLabel: "永久删除",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await api.delete(`/api/admin/mails/${encodeURIComponent(mail.id)}`);
    toast("邮件已删除。", "success");
    await reload(false);
  } catch (error) {
    toast(error.message || "删除邮件失败。", "error");
  }
}

function readComposePayload(dialogElement, createMode) {
  const title = dialogElement.querySelector("#mail-title")?.value.trim() || "";
  const sender = dialogElement.querySelector("#mail-sender")?.value.trim() || "";
  const content = dialogElement.querySelector("#mail-content")?.value || "";
  const pinned = Boolean(dialogElement.querySelector("#mail-pinned")?.checked);

  if (!title) {
    toast("请输入邮件标题。", "error");
    return null;
  }
  if (!sender) {
    toast("请输入发件人名称。", "error");
    return null;
  }
  if (!content.trim()) {
    toast("请输入邮件正文。", "error");
    return null;
  }

  if (!createMode) {
    return { title, sender, content, pinned };
  }

  const audience = dialogElement.querySelector("#mail-audience")?.value || "all";
  const ttlValue = Number(dialogElement.querySelector("#mail-ttl")?.value || 30);
  if (!Number.isSafeInteger(ttlValue) || ttlValue < 1 || ttlValue > 30) {
    toast("有效期必须是 1 到 30 之间的整数天。", "error");
    return null;
  }

  const recipients =
    audience === "users"
      ? [
          ...new Set(
            String(dialogElement.querySelector("#mail-recipients")?.value || "")
              .split(/[\n,，;；]+/)
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ]
      : [];

  if (audience === "users" && recipients.length === 0) {
    toast("请至少填写一个收件人。", "error");
    return null;
  }

  return {
    title,
    sender,
    content,
    pinned,
    audience,
    recipients,
    ttlDays: ttlValue,
  };
}
