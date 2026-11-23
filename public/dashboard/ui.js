import { icon } from "./icons.js";

const ROLE_LABELS = {
  superadmin: "超级管理员",
  admin: "管理员",
  reviewer: "审核员",
  user: "普通用户",
};

const ROLE_CLASSES = {
  superadmin: "role-superadmin",
  admin: "role-admin",
  reviewer: "role-reviewer",
  user: "role-user",
};

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeUrl(value) {
  if (typeof value !== "string") return "";
  return /^https?:\/\//i.test(value) ? value : "";
}

export function roleLabel(role) {
  return ROLE_LABELS[role] || role || "未知";
}

export function roleClass(role) {
  return ROLE_CLASSES[role] || "role-user";
}

export function initials(name) {
  const text = String(name ?? "").trim();
  if (!text) return "?";
  const chars = [...text];
  return chars.slice(0, 2).join("").toUpperCase();
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return dateFormatter.format(date);
}

export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let size = bytes / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${units[index]}`;
}

export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分`;
}

export function formatPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number >= 10 ? `${number.toFixed(0)}%` : `${number.toFixed(1)}%`;
}

export function progressClass(value) {
  return Number(value) >= 85 ? "progress-fill warn" : "progress-fill";
}

export function createUploadProgress(label = "准备上传…") {
  const wrapper = document.createElement("div");
  wrapper.className = "upload-progress";
  wrapper.hidden = true;
  wrapper.innerHTML = `
    <div class="upload-progress-meta">
      <span data-progress-label>${escapeHtml(label)}</span>
      <span data-progress-percent>0%</span>
    </div>
    <div class="progress-track"><div class="progress-fill" data-progress-fill style="width:0%"></div></div>
  `;
  const labelElement = wrapper.querySelector("[data-progress-label]");
  const percentElement = wrapper.querySelector("[data-progress-percent]");
  const fillElement = wrapper.querySelector("[data-progress-fill]");

  return {
    element: wrapper,
    show(text = label) {
      if (text) labelElement.textContent = text;
      wrapper.hidden = false;
    },
    update({ loaded, total, percent }) {
      const value = Math.max(0, Math.min(100, Number(percent) || 0));
      fillElement.style.width = `${value}%`;
      percentElement.textContent = `${Math.floor(value)}%`;
      labelElement.textContent = `${formatBytes(loaded)} / ${formatBytes(total)}`;
    },
    finish(text = "上传完成，正在处理…") {
      fillElement.style.width = "100%";
      percentElement.textContent = "100%";
      labelElement.textContent = text;
    },
    reset() {
      wrapper.hidden = true;
      fillElement.style.width = "0%";
      percentElement.textContent = "0%";
      labelElement.textContent = label;
    },
  };
}

export function debounce(fn, wait = 300) {
  let timer = null;
  return (...args) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), wait);
  };
}

export function loadingBlock(label = "正在加载…") {
  return `<div class="loading-block"><span class="spinner large"></span><span>${escapeHtml(
    label,
  )}</span></div>`;
}

export function errorBlock(message) {
  return `<div class="error-state">${icon("warning")}<strong>加载失败</strong><p>${escapeHtml(
    message,
  )}</p></div>`;
}

export function emptyState(iconName, title, description = "") {
  return `<div class="empty-state">${icon(iconName)}<strong>${escapeHtml(
    title,
  )}</strong>${
    description ? `<span>${escapeHtml(description)}</span>` : ""
  }</div>`;
}

export function setButtonBusy(button, busy) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.originalHtml) {
      button.dataset.originalHtml = button.innerHTML;
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.innerHTML = `<span class="button-spinner"></span><span class="button-label">处理中…</span>`;
  } else {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

export function toast(message, tone = "default") {
  const host = document.getElementById("snackbar-host");
  if (!host) return;
  const element = document.createElement("div");
  element.className = `snackbar ${tone}`;
  const iconName = tone === "error" ? "warning" : tone === "success" ? "check" : "info";
  element.innerHTML = `${icon(iconName)}<span>${escapeHtml(message)}</span>`;
  host.appendChild(element);
  requestAnimationFrame(() => element.classList.add("show"));
  window.setTimeout(() => {
    element.classList.remove("show");
    window.setTimeout(() => element.remove(), 220);
  }, 4200);
}

let dialogCounter = 0;

export function openDialog(options = {}) {
  const {
    title,
    body,
    actions = [],
    narrow = false,
    onClose = null,
  } = options;

  const dialog = document.createElement("dialog");
  dialog.className = narrow ? "md-dialog narrow" : "md-dialog";
  const titleId = `dialog-title-${++dialogCounter}`;
  dialog.setAttribute("aria-labelledby", titleId);

  const bodyElement = document.createElement("div");
  bodyElement.className = "dialog-body";

  const heading = document.createElement("h2");
  heading.className = "dialog-title";
  heading.id = titleId;
  heading.textContent = title || "";
  bodyElement.appendChild(heading);

  const content = document.createElement("div");
  content.className = "dialog-content";
  if (body instanceof Node) {
    content.appendChild(body);
  } else if (typeof body === "string") {
    content.innerHTML = body;
  }
  bodyElement.appendChild(content);
  dialog.appendChild(bodyElement);

  const actionsElement = document.createElement("div");
  actionsElement.className = "dialog-actions";

  for (const action of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `md-button ${action.variant || "text"}${action.danger ? " danger" : ""}`;
    if (action.icon) button.innerHTML = icon(action.icon);
    const label = document.createElement("span");
    label.className = "button-label";
    label.textContent = action.label;
    button.appendChild(label);

    button.addEventListener("click", async () => {
      if (!action.onClick) {
        dialog.close();
        return;
      }
      let keepOpen = false;
      try {
        setButtonBusy(button, true);
        keepOpen = (await action.onClick(dialog)) === false;
      } catch (error) {
        toast(error?.message || "操作失败，请稍后重试。", "error");
      } finally {
        if (dialog.open) setButtonBusy(button, false);
      }
      if (!keepOpen && dialog.open) dialog.close();
    });

    actionsElement.appendChild(button);
  }

  if (actions.length > 0) {
    dialog.appendChild(actionsElement);
  }

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (typeof onClose === "function") onClose();
  });

  document.getElementById("dialog-host").appendChild(dialog);
  dialog.showModal();
  window.setTimeout(() => {
    const focusTarget =
      dialog.querySelector("[autofocus]") ||
      dialog.querySelector("input, textarea, select") ||
      dialog.querySelector(".dialog-actions .md-button.filled");
    focusTarget?.focus();
  }, 40);

  return dialog;
}

export function confirmDialog(options = {}) {
  const {
    title,
    message,
    confirmLabel = "确认",
    cancelLabel = "取消",
    danger = false,
  } = options;

  return new Promise((resolve) => {
    let settled = false;
    openDialog({
      title,
      narrow: true,
      body: `<p class="dialog-message">${escapeHtml(message || "")}</p>`,
      actions: [
        {
          label: cancelLabel,
          onClick: () => {
            settled = true;
            resolve(false);
          },
        },
        {
          label: confirmLabel,
          variant: danger ? "danger" : "filled",
          onClick: () => {
            settled = true;
            resolve(true);
          },
        },
      ],
      onClose: () => {
        if (!settled) resolve(false);
      },
    });
  });
}

let closeMenu = null;

export function openMenu(anchor, items) {
  stopMenu();
  const layer = document.getElementById("menu-layer");
  if (!layer || !anchor) return;

  const surface = document.createElement("div");
  surface.className = "menu-surface";
  surface.setAttribute("role", "menu");

  const close = () => stopMenu();

  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `menu-item${item.danger ? " danger" : ""}`;
    button.setAttribute("role", "menuitem");
    button.innerHTML = `${icon(item.icon || "chevron_right")}<span>${escapeHtml(
      item.label,
    )}</span>`;
    button.addEventListener("click", () => {
      close();
      item.onClick?.();
    });
    surface.appendChild(button);
  }

  layer.appendChild(surface);

  const rect = anchor.getBoundingClientRect();
  surface.style.visibility = "hidden";
  const menuRect = surface.getBoundingClientRect();
  let left = rect.right - menuRect.width;
  let top = rect.bottom + 6;
  left = Math.max(8, Math.min(left, window.innerWidth - menuRect.width - 8));
  if (top + menuRect.height > window.innerHeight - 8) {
    top = rect.top - menuRect.height - 6;
  }
  surface.style.left = `${left}px`;
  surface.style.top = `${Math.max(8, top)}px`;
  surface.style.visibility = "";

  const onDocumentPointerDown = (event) => {
    if (!surface.contains(event.target)) close();
  };
  const onKeyDown = (event) => {
    if (event.key === "Escape") close();
  };
  window.setTimeout(() => {
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
  }, 0);

  closeMenu = () => {
    document.removeEventListener("pointerdown", onDocumentPointerDown, true);
    document.removeEventListener("keydown", onKeyDown);
    surface.remove();
    closeMenu = null;
  };
}

export function closeOpenMenu() {
  stopMenu();
}

function stopMenu() {
  if (closeMenu) closeMenu();
}
