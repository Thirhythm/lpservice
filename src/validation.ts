const USERNAME_PATTERN = /^[\u4e00-\u9fffA-Za-z0-9_]{2,32}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 256;

// Registration only accepts mainstream mailbox providers so that every
// account has a durable address capable of receiving verification codes.
export const ALLOWED_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "qq.com",
  "vip.qq.com",
  "foxmail.com",
  "163.com",
  "126.com",
  "yeah.net",
  "188.com",
  "139.com",
  "189.cn",
  "21cn.com",
  "sina.com",
  "sina.cn",
  "sohu.com",
  "aliyun.com",
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "ymail.com",
  "rocketmail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.net",
  "zoho.com",
  "aol.com",
]);

export function canonicalizeUsername(value: string): string {
  return value.trim().normalize("NFKC");
}

export function isValidUsername(value: string): boolean {
  return USERNAME_PATTERN.test(value);
}

export function normalizeUsername(value: string): string {
  return canonicalizeUsername(value).toLowerCase();
}

export function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1 ? "" : email.slice(at + 1).trim().toLowerCase();
}

export function isAllowedEmailDomain(
  email: string,
  allowed: ReadonlySet<string> = ALLOWED_EMAIL_DOMAINS,
): boolean {
  return allowed.has(emailDomain(email));
}

export function isValidPassword(value: string): boolean {
  return value.length >= PASSWORD_MIN_LENGTH && value.length <= PASSWORD_MAX_LENGTH;
}
