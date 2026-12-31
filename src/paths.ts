export function normalizeStoragePath(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed === "") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const parts = withLeading.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.includes("..")) {
    throw new Error(`invalid storage path: ${raw}`);
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

export function joinStoragePath(basePath: string, relativePath: string): string {
  const base = normalizeStoragePath(basePath);
  const relative = normalizeStoragePath(relativePath);
  if (base === "/") return relative;
  if (relative === "/") return base;
  return `${base}${relative}`;
}

export function stripStorageBasePath(basePath: string, storagePath: string): string {
  const base = normalizeStoragePath(basePath);
  const full = normalizeStoragePath(storagePath);
  if (base === "/") return full;
  if (full === base) return "/";
  if (!full.startsWith(`${base}/`)) {
    throw new Error(`path ${full} is outside storage base ${base}`);
  }
  return full.slice(base.length);
}

export function displayStoragePath(storagePath: string): string {
  return normalizeStoragePath(storagePath).replace(/^\/+/, "");
}

export const ENTRY_NAME_MAX_BYTES = 255;

export function resolveCloudStoragePath(basePath: string, raw: unknown): string {
  const value = typeof raw === "string" ? raw : "";
  return joinStoragePath(basePath, normalizeStoragePath(value));
}

export function cloudDisplayPath(basePath: string, storagePath: string): string {
  return stripStorageBasePath(basePath, storagePath);
}

export function isValidEntryName(name: string): boolean {
  if (name === "" || name === "." || name === "..") return false;
  if (/[/\\\u0000-\u001f\u007f]/.test(name)) return false;
  return Buffer.byteLength(name, "utf8") <= ENTRY_NAME_MAX_BYTES;
}

export function parentStoragePath(storagePath: string): string {
  const normalized = normalizeStoragePath(storagePath);
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "/" : normalized.slice(0, index);
}

export function encodeStoragePath(storagePath: string): string {
  return normalizeStoragePath(storagePath)
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function buildDownloadUrl(siteUrl: string, storagePath: string): string {
  const base = siteUrl.trim().replace(/\/+$/, "");
  if (base === "") throw new Error("download site URL is empty");
  return new URL(`${base}/d/${encodeStoragePath(storagePath)}`).toString();
}
