import { AccountError, type AccountRole, type ListUsersParams } from "./accounts.js";
import { isAccountRole } from "./roles.js";

export interface UsersQuery {
  q?: unknown;
  search?: unknown;
  role?: unknown;
  page?: unknown;
  perPage?: unknown;
}

export function parseListUsersQuery(query: unknown): ListUsersParams {
  const input = (query ?? {}) as UsersQuery;
  return {
    search: queryString(input.search) ?? queryString(input.q),
    role: optionalRole(input.role),
    page: queryInteger(input.page, 1, "page"),
    perPage: queryInteger(input.perPage, 50, "perPage"),
  };
}

function queryString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

function queryInteger(value: unknown, fallback: number, field: string): number {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new AccountError(400, "invalid_input", `${field} must be a positive integer`);
  }
  return parsed;
}

function optionalRole(value: unknown): AccountRole | undefined {
  const raw = queryString(value);
  if (raw === undefined || raw === "") return undefined;
  if (!isAccountRole(raw)) {
    throw new AccountError(
      400,
      "invalid_role",
      "role must be superadmin, admin, reviewer or user",
    );
  }
  return raw;
}
