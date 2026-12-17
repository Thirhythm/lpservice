import { api, setApiToken, setUnauthorizedHandler } from "./api.js";
import { hydrateIcons, icon } from "./icons.js";
import { requestVerificationCode, startCooldown } from "./verification.js";
import {
  closeOpenMenu,
  errorBlock,
  openDialog,
  roleClass,
  roleLabel,
  setButtonBusy,
  toast,
} from "./ui.js";
import { renderAccount } from "./views/account.js";
import { renderMyCharts, renderSubmitChart } from "./views/charts.js";
import { renderCloud } from "./views/cloud.js";
import { renderMails } from "./views/mails.js";
import { renderMaintenance } from "./views/maintenance.js";
import { renderOverview } from "./views/overview.js";
import { renderUsers } from "./views/users.js";

const TOKEN_KEY = "lpservice.dashboard.token";
const MANAGER_ROLES = ["superadmin", "admin", "reviewer"];
const ALL_ROLES = ["superadmin", "admin", "reviewer", "user"];

const ROUTES = [
  {
    id: "overview",
    title: "仪表板",
    icon: "dashboard",
    roles: MANAGER_ROLES,
    render: renderOverview,
  },
  {
    id: "users",
    title: "用户管理",
    icon: "users",
    roles: ["superadmin", "admin"],
    render: renderUsers,
  },
  {
    id: "cloud",
    title: "云资源管理",
    icon: "cloud",
    roles: MANAGER_ROLES,
    render: renderCloud,
  },
  {
    id: "mails",
    title: "邮件管理",
    icon: "mail",
    roles: ["superadmin", "admin"],
    render: renderMails,
  },
  {
    id: "maintenance",
    title: "维护模式",
    icon: "build",
    roles: ["superadmin"],
    render: renderMaintenance,
  },
  {
    id: "charts",
    title: "我的谱面",
    icon: "folder",
    roles: ["user"],
    render: renderMyCharts,
  },
  {
    id: "submit",
    title: "投递谱面",
    icon: "upload",
    roles: ["user", "reviewer"],
    render: renderSubmitChart,
  },
  {
    id: "account",
    title: "账户设置",
    icon: "person",
    roles: ALL_ROLES,
    hidden: true,
    render: renderAccount,
  },
];

const loginView = document.getElementById("login-view");
const appShell = document.getElementById("app-shell");
const loginForm = document.getElementById("login-form");
const loginEmail = document.getElementById("login-email");
const loginPassword = document.getElementById("login-password");
const loginError = document.getElementById("login-error");
const loginButton = document.getElementById("login-submit");
const forgotButton = document.getElementById("forgot-button");
const registerButton = document.getElementById("register-button");
const navList = document.getElementById("nav-list");
const pageRoot = document.getElementById("page-root");
const pageTitle = document.getElementById("page-title");
const topRoleChip = document.getElementById("top-role-chip");
const drawerAvatar = document.getElementById("drawer-avatar");
const drawerUsername = document.getElementById("drawer-username");
const drawerEmail = document.getElementById("drawer-email");
const accountButton = document.getElementById("account-button");
const logoutButton = document.getElementById("logout-button");
const menuButton = document.getElementById("menu-button");
const drawerScrim = document.getElementById("drawer-scrim");
const roleChip = document.getElementById("top-role-chip");

let currentUser = null;
let currentDispose = null;
let renderGeneration = 0;
let currentRouteId = null;

hydrateIcons();

setUnauthorizedHandler(() => {
  if (!loginView.hidden) return;
  clearSession();
  showLogin("登录状态已失效，请重新登录。");
});

bindLogin();
bindAuthLinks();
bindShell();

const storedToken = readToken();
if (storedToken) {
  setApiToken(storedToken);
  void restoreSession();
} else {
  showLogin();
}

async function restoreSession() {
  try {
    const data = await api.get("/api/account/me");
    if (!ALL_ROLES.includes(data.user.role)) {
      clearSession();
      showLogin("该账户无权访问。");
      return;
    }
    await enterApp(data.user);
  } catch (error) {
    if (loginView.hidden) {
      clearSession();
      showLogin(error.message || "登录状态已失效，请重新登录。");
    }
  }
}

function bindLogin() {
  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    setLoginError("");
    const email = loginEmail.value.trim();
    const password = loginPassword.value;

    if (!email || !password) {
      setLoginError("请输入邮箱和密码。");
      return;
    }
    if (!EMAIL_PATTERN.test(email)) {
      setLoginError("请输入有效的邮箱地址。");
      return;
    }

    setButtonBusy(loginButton, true);
    try {
      const result = await api.post("/api/account/login", {
        email,
        password,
      });

      setApiToken(result.token);
      writeToken(result.token);
      loginPassword.value = "";
      await enterApp(result.user);
    } catch (error) {
      setLoginError(error.message || "登录失败，请稍后重试。");
    } finally {
      setButtonBusy(loginButton, false);
    }
  });
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9_]{2,32}$/u;
const CODE_PATTERN = /^\d{6}$/;

function bindAuthLinks() {
  forgotButton?.addEventListener("click", openPasswordResetDialog);
  registerButton?.addEventListener("click", openRegisterDialog);
}

function openRegisterDialog() {
  setLoginError("");
  let stopCooldown = () => {};
  const dialog = openDialog({
    title: "注册账户",
    body: `
      <form id="register-form" class="auth-form" novalidate>
        <label class="text-field" for="register-username">
          <span class="text-field-label">用户名</span>
          <input id="register-username" autocomplete="username" spellcheck="false" maxlength="32" required />
        </label>
        <label class="text-field" for="register-email">
          <span class="text-field-label">邮箱</span>
          <input id="register-email" type="email" autocomplete="email" spellcheck="false" maxlength="254" required />
        </label>
        <div class="code-row">
          <label class="text-field" for="register-code">
            <span class="text-field-label">验证码</span>
            <input id="register-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required />
          </label>
          <button id="register-send" class="md-button tonal" type="button">
            <span class="button-label">发送验证码</span>
          </button>
        </div>
        <label class="text-field" for="register-password">
          <span class="text-field-label">密码</span>
          <input id="register-password" type="password" autocomplete="new-password" maxlength="256" required />
        </label>
        <p id="register-error" class="form-error" role="alert" hidden></p>
        <p class="dialog-hint">仅支持主流邮箱（QQ、163、126、Gmail、Outlook 等）。</p>
      </form>
    `,
    actions: [
      { label: "取消" },
      {
        label: "注册",
        variant: "filled",
        onClick: () => submitRegistration(dialog),
      },
    ],
    onClose: () => stopCooldown(),
  });

  const sendButton = dialog.querySelector("#register-send");
  const emailInput = dialog.querySelector("#register-email");
  const errorElement = dialog.querySelector("#register-error");
  sendButton?.addEventListener("click", async () => {
    const sent = await requestVerificationCode({
      button: sendButton,
      emailInput,
      errorElement,
      endpoint: "/api/account/register/code",
    });
    if (sent) stopCooldown = startCooldown(sendButton);
  });
}

function openPasswordResetDialog() {
  setLoginError("");
  let stopCooldown = () => {};
  const dialog = openDialog({
    title: "找回密码",
    body: `
      <form id="password-reset-form" class="auth-form" novalidate>
        <label class="text-field" for="reset-email">
          <span class="text-field-label">邮箱</span>
          <input id="reset-email" type="email" autocomplete="email" spellcheck="false" maxlength="254" required />
        </label>
        <div class="code-row">
          <label class="text-field" for="reset-code">
            <span class="text-field-label">验证码</span>
            <input id="reset-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required />
          </label>
          <button id="reset-send" class="md-button tonal" type="button">
            <span class="button-label">发送验证码</span>
          </button>
        </div>
        <label class="text-field" for="reset-password">
          <span class="text-field-label">新密码</span>
          <input id="reset-password" type="password" autocomplete="new-password" maxlength="256" required />
        </label>
        <p id="reset-error" class="form-error" role="alert" hidden></p>
      </form>
    `,
    actions: [
      { label: "取消" },
      {
        label: "重置密码",
        variant: "filled",
        onClick: () => submitPasswordReset(dialog),
      },
    ],
    onClose: () => stopCooldown(),
  });

  const sendButton = dialog.querySelector("#reset-send");
  const emailInput = dialog.querySelector("#reset-email");
  const errorElement = dialog.querySelector("#reset-error");
  sendButton?.addEventListener("click", async () => {
    const sent = await requestVerificationCode({
      button: sendButton,
      emailInput,
      errorElement,
      endpoint: "/api/account/password-reset/code",
    });
    if (sent) stopCooldown = startCooldown(sendButton);
  });
}

async function submitRegistration(dialog) {
  const username = (dialog.querySelector("#register-username")?.value ?? "")
    .normalize("NFKC")
    .trim();
  const email = dialog.querySelector("#register-email")?.value.trim() ?? "";
  const code = dialog.querySelector("#register-code")?.value.trim() ?? "";
  const password = dialog.querySelector("#register-password")?.value ?? "";
  const errorElement = dialog.querySelector("#register-error");

  if (!USERNAME_PATTERN.test(username)) {
    showFormError(errorElement, "用户名需为 2-32 位中文、字母、数字或下划线。");
    return false;
  }
  if (!EMAIL_PATTERN.test(email)) {
    showFormError(errorElement, "请输入有效的邮箱地址。");
    return false;
  }
  if (!CODE_PATTERN.test(code)) {
    showFormError(errorElement, "请输入 6 位验证码。");
    return false;
  }
  if (password.length < 8 || password.length > 256) {
    showFormError(errorElement, "密码长度需为 8-256 位。");
    return false;
  }

  clearFormError(errorElement);
  try {
    const result = await api.post("/api/account/register", {
      username,
      email,
      password,
      code,
    });
    setApiToken(result.token);
    writeToken(result.token);
    loginPassword.value = "";
    await enterApp(result.user);
    return true;
  } catch (error) {
    showFormError(errorElement, error.message || "注册失败，请稍后重试。");
    return false;
  }
}

async function submitPasswordReset(dialog) {
  const email = dialog.querySelector("#reset-email")?.value.trim() ?? "";
  const code = dialog.querySelector("#reset-code")?.value.trim() ?? "";
  const newPassword = dialog.querySelector("#reset-password")?.value ?? "";
  const errorElement = dialog.querySelector("#reset-error");

  if (!EMAIL_PATTERN.test(email)) {
    showFormError(errorElement, "请输入有效的邮箱地址。");
    return false;
  }
  if (!CODE_PATTERN.test(code)) {
    showFormError(errorElement, "请输入 6 位验证码。");
    return false;
  }
  if (newPassword.length < 8 || newPassword.length > 256) {
    showFormError(errorElement, "密码长度需为 8-256 位。");
    return false;
  }

  clearFormError(errorElement);
  try {
    await api.post("/api/account/password-reset", { email, code, newPassword });
    loginEmail.value = email;
    toast("密码已重置，请使用新密码登录。", "success");
    return true;
  } catch (error) {
    showFormError(errorElement, error.message || "密码重置失败，请稍后重试。");
    return false;
  }
}

function showFormError(element, message) {
  if (!element) return;
  element.textContent = message;
  element.hidden = false;
}

function clearFormError(element) {
  if (!element) return;
  element.textContent = "";
  element.hidden = true;
}

function bindShell() {
  logoutButton.addEventListener("click", logout);
  accountButton.addEventListener("click", () => {
    closeDrawer();
    if (currentRouteId !== "account") {
      location.hash = "#/account";
    }
  });

  navList.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-route]") : null;
    if (!target) return;
    closeDrawer();
    const routeId = target.dataset.route;
    if (routeId && routeId !== currentRouteId) {
      location.hash = `#/${routeId}`;
    }
  });

  menuButton.addEventListener("click", () => {
    appShell.classList.toggle("drawer-open");
  });
  drawerScrim.addEventListener("click", closeDrawer);

  window.addEventListener("hashchange", () => {
    void renderRoute();
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDrawer();
  });

  window.addEventListener("storage", (event) => {
    if (event.key === TOKEN_KEY && !event.newValue && currentUser) {
      clearSession();
      showLogin("已在其他标签页退出登录。");
    }
  });
}

async function enterApp(user) {
  currentUser = user;
  loginView.hidden = true;
  appShell.hidden = false;

  updateAccountUI(user);
  buildNavigation(user);
  await renderRoute();
}

function updateAccountUI(user) {
  drawerAvatar.textContent = initials(user.username);
  drawerUsername.textContent = user.username;
  drawerEmail.textContent = user.email;
  topRoleChip.textContent = roleLabel(user.role);
  topRoleChip.className = `chip role-chip ${roleClass(user.role)}`;
  if (roleChip) roleChip.title = `当前角色：${roleLabel(user.role)}`;
}

function applyUser(user) {
  currentUser = user;
  updateAccountUI(user);
}

function buildNavigation(user) {
  navList.innerHTML = ROUTES.filter(
    (route) => !route.hidden && route.roles.includes(user.role),
  )
    .map(
      (route) => `
        <button class="nav-item" type="button" data-route="${route.id}">
          ${icon(route.icon)}
          <span>${route.title}</span>
        </button>
      `,
    )
    .join("");
}

async function renderRoute() {
  if (!currentUser) return;

  const requested = readRouteId();
  let activeRoute = requested
    ? ROUTES.find(
        (item) => item.id === requested && item.roles.includes(currentUser.role),
      )
    : undefined;

  if (!activeRoute) {
    const fallback = ROUTES.find(
      (item) => !item.hidden && item.roles.includes(currentUser.role),
    );
    if (!fallback) return;
    if (requested !== null && requested !== fallback.id) {
      location.hash = `#/${fallback.id}`;
      return;
    }
    activeRoute = fallback;
  }

  disposeCurrent();
  currentRouteId = activeRoute.id;
  setActiveNavigation(activeRoute.id);
  pageTitle.textContent = activeRoute.title;
  document.title = `${activeRoute.title} · LuoPulse Adornment Console`;
  window.scrollTo(0, 0);

  const generation = ++renderGeneration;
  pageRoot.innerHTML = "";

  try {
    const dispose = await activeRoute.render(pageRoot, {
      user: currentUser,
      navigate: (routeId) => {
        location.hash = `#/${routeId}`;
      },
      updateUser: applyUser,
    });
    if (generation !== renderGeneration) {
      if (typeof dispose === "function") dispose();
      return;
    }
    currentDispose = typeof dispose === "function" ? dispose : null;
  } catch (error) {
    if (generation !== renderGeneration) return;
    pageRoot.innerHTML = `
      <section class="page">
        ${errorBlock(error.message || "页面加载失败，请稍后重试。")}
        <div class="toolbar">
          <button class="md-button tonal" type="button" id="route-retry">
            ${icon("refresh")}<span class="button-label">重新加载</span>
          </button>
        </div>
      </section>
    `;
    pageRoot.querySelector("#route-retry")?.addEventListener("click", () => {
      void renderRoute();
    });
    toast(error.message || "页面加载失败。", "error");
  }
}

function setActiveNavigation(routeId) {
  for (const item of navList.querySelectorAll("[data-route]")) {
    item.classList.toggle("active", item.dataset.route === routeId);
  }
}

async function logout() {
  logoutButton.disabled = true;
  try {
    await api.post("/api/account/logout");
  } catch {
    // The local session is cleared even if the server token already expired.
  } finally {
    logoutButton.disabled = false;
  }
  clearSession();
  showLogin("已退出登录。");
}

function showLogin(message = "") {
  disposeCurrent();
  currentUser = null;
  currentRouteId = null;
  appShell.hidden = true;
  loginView.hidden = false;
  closeDrawer();
  document.title = "登录 · LuoPulse Adornment Console";
  setLoginError(message);
  window.setTimeout(() => loginEmail.focus(), 60);
}

function setLoginError(message) {
  if (!message) {
    loginError.hidden = true;
    loginError.textContent = "";
    return;
  }
  loginError.hidden = false;
  loginError.textContent = message;
}

function disposeCurrent() {
  renderGeneration += 1;
  closeOpenMenu();
  for (const dialog of document.querySelectorAll("#dialog-host dialog[open]")) {
    dialog.close();
  }
  if (typeof currentDispose === "function") {
    try {
      currentDispose();
    } catch {
      // Ignore cleanup errors from a view being replaced.
    }
  }
  currentDispose = null;
}

function closeDrawer() {
  appShell.classList.remove("drawer-open");
}

function readRouteId() {
  const raw = location.hash.replace(/^#\/?/, "").trim();
  return raw || null;
}

function readToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeToken(token) {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // The in-memory token still works for the current page.
  }
}

function clearSession() {
  setApiToken(null);
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore storage access errors.
  }
}

function initials(name) {
  const chars = [...String(name || "").trim()];
  return chars.slice(0, 2).join("").toUpperCase() || "?";
}
