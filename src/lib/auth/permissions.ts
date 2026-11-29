/**
 * Role -> permission map. MUST mirror the `staff_roles` seed in migration 0001
 * (tests/unit/permissions.test.ts fails if they drift). These checks gate server
 * actions and pages; row-level security in the database is the second, independent layer.
 */
export type Role = "owner" | "org_admin" | "studio_manager" | "front_desk" | "analyst" | "member";

export type Permission =
  | "org.manage" | "settings.manage" | "staff.manage" | "rewards.manage" | "rewards.redeem" | "campaigns.manage"
  | "campaigns.approve" | "reports.view" | "reports.export" | "integrations.manage" | "members.view" | "loyalty.adjust"
  | "self.view" | "self.preferences";

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  owner: ["org.manage", "settings.manage", "staff.manage", "rewards.manage", "rewards.redeem", "campaigns.manage", "campaigns.approve", "reports.view", "reports.export", "integrations.manage", "members.view", "loyalty.adjust"],
  org_admin: ["settings.manage", "staff.manage", "rewards.manage", "rewards.redeem", "campaigns.manage", "campaigns.approve", "reports.view", "reports.export", "integrations.manage", "members.view", "loyalty.adjust"],
  studio_manager: ["rewards.redeem", "campaigns.manage", "reports.view", "members.view", "loyalty.adjust"],
  front_desk: ["rewards.redeem", "members.view"],
  analyst: ["reports.view", "reports.export"],
  member: ["self.view", "self.preferences"],
};

export const ROLE_LABELS: Record<Role, string> = {
  owner: "Owner", org_admin: "Administrator", studio_manager: "Studio manager", front_desk: "Front desk", analyst: "Analyst (read-only)", member: "Member",
};

export const hasPermission = (role: Role, p: Permission) => ROLE_PERMISSIONS[role].includes(p);

export class PermissionError extends Error {
  constructor(public permission: Permission) {
    super(`Missing permission: ${permission}`);
  }
}
