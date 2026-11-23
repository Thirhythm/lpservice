import type { FastifyInstance } from "fastify";

// Tests act as authenticated clients by default. Use the returned raw inject
// to verify requests that intentionally omit the API key.
export function installDefaultApiKey(
  app: FastifyInstance,
  apiKey: string,
): FastifyInstance["inject"] {
  const rawInject = app.inject.bind(app);
  (app as { inject: FastifyInstance["inject"] }).inject = ((
    options: unknown,
    callback?: unknown,
  ) => {
    const normalized =
      typeof options === "string" ? { url: options } : (options as Record<string, unknown>);
    const headers =
      normalized.headers && typeof normalized.headers === "object"
        ? (normalized.headers as Record<string, string>)
        : {};
    return rawInject(
      { ...normalized, headers: { "x-api-key": apiKey, ...headers } },
      callback as never,
    );
  }) as FastifyInstance["inject"];
  return rawInject;
}
