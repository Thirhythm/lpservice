let authToken = null;
let unauthorizedHandler = () => {};

export class ApiError extends Error {
  constructor(message, status = 0, code = "request_failed", payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export function setApiToken(token) {
  authToken = token || null;
}

export function getApiToken() {
  return authToken;
}

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === "function" ? handler : () => {};
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (authToken) headers.set("Authorization", `Bearer ${authToken}`);

  let body = options.body;
  if (options.json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.json);
  }

  let response;
  try {
    response = await fetch(path, {
      method: options.method || "GET",
      headers,
      body,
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
    if (response.status === 401 && authToken) {
      authToken = null;
      unauthorizedHandler();
    }
    const message =
      payload?.message ||
      payload?.error ||
      `请求失败（HTTP ${response.status}）`;
    throw new ApiError(message, response.status, payload?.error || "request_failed", payload);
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
  upload(path, file, overwrite = false) {
    const url = `${path}${path.includes("?") ? "&" : "?"}overwrite=${overwrite ? "true" : "false"}`;
    return request(url, {
      method: "PUT",
      body: file,
      headers: { "Content-Type": "application/octet-stream" },
    });
  },
};
