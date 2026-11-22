import { api, setApiToken, setUnauthorizedHandler } from "./api.js";
import { hydrateIcons, icon } from "./icons.js";
import {
  closeOpenMenu,
  errorBlock,
  roleClass,
  roleLabel,
  setButtonBusy,
  toast,
} from "./ui.js";
import { renderCloud } from "./views/cloud.js";
import { renderMails } from "./views/mails.js";
import { renderMaintenance } from "./views/maintenance.js";
import { renderOverview } from "./views/overview.js";
import { renderUsers } from "./views/users.js";

const TOKEN_KEY = "lpserver.dashboard.token";
const MANAGER_ROLES = ["superadmin", "admin", "reviewer"];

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
];

const loginView = document.getElementById("login-view");
const appShell = document.getElementById("app-shell");
const loginForm = document.getElementById("login-form");
const loginIdentifier = document.getElementById("login-identifier");
const loginPassword = document.getElementById("login-password");
const loginError = document.getElementById("login-error");
const loginButton = document.getElementById("login-submit");
const navList = document.getElementById("nav-list");
const pageRoot = document.getElementById("page-root");
const pageTitle = document.getElementById("page-title");
const topRoleChip = document.getElementById("top-role-chip");
const drawerAvatar = document.getElementById("drawer-avatar");
const drawerUsername = document.getElementById("drawer-username");
const drawerEmail = document.getElementById("drawer-email");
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
    if (!MANAGER_ROLES.includes(data.user.role)) {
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
    const identifier = loginIdentifier.value.trim();
    const password = loginPassword.value;

    if (!identifier || !password) {
      setLoginError("请输入用户名或邮箱以及密码。");
      return;
    }

    setButtonBusy(loginButton, true);
    try {
      const result = await api.post("/api/account/login", {
        identifier,
        password,
      });

      if (!MANAGER_ROLES.includes(result.user.role)) {
        setApiToken(result.token);
        try {
          await api.post("/api/account/logout");
        } catch {
          // Ignore cleanup errors for an unauthorized account.
        }
        setApiToken(null);
        setLoginError("该账户无权访问。");
        return;
      }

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

function bindShell() {
  logoutButton.addEventListener("click", logout);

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

  drawerAvatar.textContent = initials(user.username);
  drawerUsername.textContent = user.username;
  drawerEmail.textContent = user.email;
  topRoleChip.textContent = roleLabel(user.role);
  topRoleChip.className = `chip role-chip ${roleClass(user.role)}`;
  if (roleChip) roleChip.title = `当前角色：${roleLabel(user.role)}`;

  buildNavigation(user);
  await renderRoute();
}

function buildNavigation(user) {
  navList.innerHTML = ROUTES.filter((route) => route.roles.includes(user.role))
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
  const route = ROUTES.find((item) => item.id === requested);
  if (!route || !route.roles.includes(currentUser.role)) {
    if (requested !== "overview") {
      location.hash = "#/overview";
      return;
    }
  }

  const activeRoute = route && route.roles.includes(currentUser.role) ? route : ROUTES[0];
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
  window.setTimeout(() => loginIdentifier.focus(), 60);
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
  return raw || "overview";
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
