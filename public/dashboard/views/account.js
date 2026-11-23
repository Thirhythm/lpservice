import { api } from "../api.js";
import { icon } from "../icons.js";
import {
  escapeHtml,
  formatDate,
  initials,
  openDialog,
  roleClass,
  roleLabel,
  toast,
} from "../ui.js";
import { requestVerificationCode, startCooldown } from "../verification.js";

const USERNAME_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9_]{2,32}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_PATTERN = /^\d{6}$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 256;

export async function renderAccount(root, ctx) {
  let user = ctx.user;

  function render() {
    root.innerHTML = `
      <section class="page">
        <div class="page-head">
          <div>
            <h2>账户设置</h2>
          </div>
          <div class="toolbar">
            <button class="md-button tonal" id="account-edit" type="button">
              ${icon("edit")}<span class="button-label">编辑资料</span>
            </button>
            <button class="md-button filled" id="account-password" type="button">
              ${icon("lock")}<span class="button-label">修改密码</span>
            </button>
          </div>
        </div>
        <article class="table-card account-card">
          <div class="account-hero">
            <span class="avatar account-avatar">${escapeHtml(initials(user.username))}</span>
            <div class="account-hero-copy">
              <strong>${escapeHtml(user.username)}</strong>
              <span>${escapeHtml(user.email)}</span>
            </div>
          </div>
          <dl class="account-meta">
            <div class="account-meta-row">
              <dt>角色</dt>
              <dd><span class="chip ${roleClass(user.role)}">${escapeHtml(
                roleLabel(user.role),
              )}</span></dd>
            </div>
            <div class="account-meta-row">
              <dt>注册时间</dt>
              <dd class="mono">${escapeHtml(formatDate(user.createdAt))}</dd>
            </div>
          </dl>
        </article>
      </section>
    `;

    root.querySelector("#account-edit").addEventListener("click", openProfileDialog);
    root.querySelector("#account-password").addEventListener("click", openPasswordDialog);
  }

  function applyUser(next) {
    user = next;
    ctx.updateUser(next);
    render();
  }

  function openProfileDialog() {
    let stopCooldown = () => {};
    const dialog = openDialog({
      title: "编辑资料",
      body: `
        <form id="account-profile-form" class="form-stack" autocomplete="off">
          <label class="text-field">
            <span class="text-field-label">用户名</span>
            <input id="account-username" type="text" maxlength="32" autofocus value="${escapeHtml(
              user.username,
            )}" />
          </label>
          <label class="text-field">
            <span class="text-field-label">邮箱</span>
            <input id="account-email" type="email" maxlength="254" value="${escapeHtml(
              user.email,
            )}" />
          </label>
          <div class="code-row" id="account-code-row" hidden>
            <label class="text-field">
              <span class="text-field-label">新邮箱验证码</span>
              <input id="account-email-code" inputmode="numeric" maxlength="6" autocomplete="one-time-code" />
            </label>
            <button id="account-email-send" class="md-button tonal" type="button">
              <span class="button-label">发送验证码</span>
            </button>
          </div>
        </form>
      `,
      actions: [
        { label: "取消" },
        {
          label: "保存",
          variant: "filled",
          onClick: async (dialogElement) => {
            const username = (dialogElement.querySelector("#account-username").value ?? "")
              .normalize("NFKC")
              .trim();
            const email = dialogElement.querySelector("#account-email").value.trim();
            const code = dialogElement.querySelector("#account-email-code").value.trim();

            if (!USERNAME_PATTERN.test(username)) {
              toast("用户名需为 2-32 位中文、字母、数字或下划线。", "error");
              return false;
            }
            if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
              toast("请输入有效的邮箱地址。", "error");
              return false;
            }

            const changesEmail = email.toLowerCase() !== user.email.toLowerCase();
            if (changesEmail && !CODE_PATTERN.test(code)) {
              toast("请输入新邮箱收到的 6 位验证码。", "error");
              return false;
            }

            const payload = {};
            if (username !== user.username) payload.username = username;
            if (changesEmail) {
              payload.email = email;
              payload.code = code;
            }
            if (Object.keys(payload).length === 0) {
              toast("没有需要保存的更改。", "error");
              return false;
            }

            let result;
            try {
              result = await api.patch("/api/account/me", payload);
            } catch (error) {
              if (error?.code === "account_exists") {
                toast("该用户名或邮箱已被占用。", "error");
                return false;
              }
              throw error;
            }
            applyUser(result.user);
            toast("账户资料已更新。", "success");
          },
        },
      ],
      onClose: () => stopCooldown(),
    });

    const emailInput = dialog.querySelector("#account-email");
    const codeRow = dialog.querySelector("#account-code-row");
    const codeInput = dialog.querySelector("#account-email-code");
    const sendButton = dialog.querySelector("#account-email-send");

    const syncCodeRow = () => {
      const changed = emailInput.value.trim().toLowerCase() !== user.email.toLowerCase();
      codeRow.hidden = !changed;
      if (!changed) codeInput.value = "";
    };
    emailInput.addEventListener("input", syncCodeRow);
    syncCodeRow();

    sendButton.addEventListener("click", async () => {
      const sent = await requestVerificationCode({
        button: sendButton,
        emailInput,
        endpoint: "/api/account/email-change/code",
      });
      if (sent) stopCooldown = startCooldown(sendButton);
    });
  }

  function openPasswordDialog() {
    openDialog({
      title: "修改密码",
      narrow: true,
      body: `
        <form id="account-password-form" class="form-stack">
          <label class="text-field">
            <span class="text-field-label">原密码</span>
            <input id="account-current-password" type="password" maxlength="256" autocomplete="current-password" autofocus />
          </label>
          <label class="text-field">
            <span class="text-field-label">新密码</span>
            <input id="account-new-password" type="password" maxlength="256" autocomplete="new-password" />
          </label>
          <label class="text-field">
            <span class="text-field-label">确认新密码</span>
            <input id="account-confirm-password" type="password" maxlength="256" autocomplete="new-password" />
          </label>
          <p class="form-hint">修改后，其他设备上的登录会话将失效。</p>
        </form>
      `,
      actions: [
        { label: "取消" },
        {
          label: "修改密码",
          variant: "filled",
          onClick: async (dialog) => {
            const currentPassword = dialog.querySelector("#account-current-password").value;
            const newPassword = dialog.querySelector("#account-new-password").value;
            const confirmPassword = dialog.querySelector("#account-confirm-password").value;

            if (!currentPassword) {
              toast("请输入原密码。", "error");
              return false;
            }
            if (
              newPassword.length < PASSWORD_MIN_LENGTH ||
              newPassword.length > PASSWORD_MAX_LENGTH
            ) {
              toast(`新密码需为 ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} 个字符。`, "error");
              return false;
            }
            if (newPassword !== confirmPassword) {
              toast("两次输入的新密码不一致。", "error");
              return false;
            }

            try {
              await api.put("/api/account/password", { currentPassword, newPassword });
            } catch (error) {
              if (error?.code === "invalid_current_password") {
                toast("原密码不正确。", "error");
                return false;
              }
              throw error;
            }
            toast("密码已修改，其他设备上的登录已失效。", "success");
          },
        },
      ],
    });
  }

  render();
}
