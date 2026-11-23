export type AccountRole = "superadmin" | "admin" | "reviewer" | "user";

export const ASSIGNABLE_ROLES = ["user", "reviewer", "admin", "superadmin"] as const;

export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

const ROLE_RANK: Record<AccountRole, number> = {
  user: 1,
  reviewer: 2,
  admin: 3,
  superadmin: 4,
};

export function isAssignableRole(value: unknown): value is AssignableRole {
  return (
    value === "user" ||
    value === "reviewer" ||
    value === "admin" ||
    value === "superadmin"
  );
}

export function isAccountRole(value: unknown): value is AccountRole {
  return (
    value === "superadmin" ||
    value === "admin" ||
    value === "reviewer" ||
    value === "user"
  );
}

export function hasRoleAtLeast(role: AccountRole, minimum: AccountRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}
