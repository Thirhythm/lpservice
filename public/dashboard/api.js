let unauthorizedHandler = () => {};

const CSRF_COOKIE = "lpservice_csrf";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class ApiError extends Error {
  constructor(message, status = 0, code = "request_failed", payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === "function" ? handler : () => {};
}

function errorCode(status, payload) {
  if (status === 400 && payload?.statusCode === 400 && payload?.error === "Bad Request") {
    return "validation_error";
  }
  return payload?.error || "request_failed";
}

function readCsrfToken() {
  const prefix = `${CSRF_COOKIE}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) continue;
    const raw = trimmed.slice(prefix.length);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return "";
}

function isUnsafeMethod(method) {
  return !SAFE_METHODS.has(String(method || "GET").toUpperCase());
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const method = options.method || "GET";
  if (isUnsafeMethod(method)) {
    const csrf = readCsrfToken();
    if (csrf) headers.set("X-CSRF-Token", csrf);
  }

  let body = options.body;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  }

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body,
      credentials: "same-origin",
      signal: options.signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError("网络连接失败，请检查服务是否可用。", 0, "network_error");
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    if (response.status === 401) {
      unauthorizedHandler();
    }
    const message =
      payload?.message ||
      payload?.error ||
      `请求失败（HTTP ${response.status}）`;
    throw new ApiError(message, response.status, errorCode(response.status, payload), payload);
  }

  return payload;
}

export const api = {
  get(path) {
    return request(path);
  },
  post(path, json) {
    return request(path, { method: "POST", json });
  },
  put(path, json) {
    return request(path, { method: "PUT", json });
  },
  patch(path, json) {
    return request(path, { method: "PATCH", json });
  },
  delete(path) {
    return request(path, { method: "DELETE" });
  },
  upload(path, file, overwrite = false, onProgress = null) {
    const url = `${path}${path.includes("?") ? "&" : "?"}overwrite=${overwrite ? "true" : "false"}`;
    return uploadRequest(url, file, onProgress);
  },
};

function uploadRequest(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    const csrf = readCsrfToken();
    if (csrf) xhr.setRequestHeader("X-CSRF-Token", csrf);

    if (typeof onProgress === "function") {
      xhr.upload.addEventListener("progress", (event) => {
        const total = event.lengthComputable ? event.total : file.size;
        const percent = total > 0 ? Math.min(100, (event.loaded / total) * 100) : 0;
        onProgress({ loaded: event.loaded, total, percent });
      });
    }

    xhr.addEventListener("load", () => {
      const text = xhr.responseText || "";
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        if (xhr.status === 401) {
          unauthorizedHandler();
        }
        const message =
          payload?.message || payload?.error || `请求失败（HTTP ${xhr.status}）`;
        reject(new ApiError(message, xhr.status, errorCode(xhr.status, payload), payload));
        return;
      }
      resolve(payload);
    });
    xhr.addEventListener("error", () => {
      reject(new ApiError("网络连接失败，请检查服务是否可用。", 0, "network_error"));
    });

    xhr.send(file);
  });
}
