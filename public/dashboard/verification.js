import { api } from "./api.js";
import { setButtonBusy, toast } from "./ui.js";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function requestVerificationCode({
  button,
  emailInput,
  errorElement,
  endpoint,
}) {
  const email = emailInput?.value.trim() ?? "";
  if (!EMAIL_PATTERN.test(email)) {
    reportError(errorElement, "请输入有效的邮箱地址。");
    emailInput?.focus();
    return false;
  }

  clearError(errorElement);
  setButtonBusy(button, true);
  try {
    await api.post(endpoint, { email });
    toast("验证码已发送，请查收邮箱。", "success");
    return true;
  } catch (error) {
    reportError(errorElement, error.message || "验证码发送失败，请稍后重试。");
    return false;
  } finally {
    setButtonBusy(button, false);
  }
}

export function startCooldown(button, seconds = 60) {
  const label = button.querySelector(".button-label") ?? button;
  let remaining = seconds;
  button.disabled = true;
  label.textContent = `${remaining}s 后重发`;
  const timer = window.setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      window.clearInterval(timer);
      button.disabled = false;
      label.textContent = "发送验证码";
      return;
    }
    label.textContent = `${remaining}s 后重发`;
  }, 1000);
  return () => {
    window.clearInterval(timer);
    button.disabled = false;
    label.textContent = "发送验证码";
  };
}

function reportError(element, message) {
  if (element) {
    element.textContent = message;
    element.hidden = false;
    return;
  }
  toast(message, "error");
}

function clearError(element) {
  if (!element) return;
  element.textContent = "";
  element.hidden = true;
}
