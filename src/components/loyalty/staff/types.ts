/** Shared, client-safe types for the staff loyalty forms and the redemption desk. */

export interface FormState {
  status: "idle" | "ok" | "error";
  message?: string;
  fieldErrors?: Record<string, string>;
  /** Echo of what was submitted, so a failed save never wipes the form. */
  values?: Record<string, string | string[]>;
}

export const IDLE_FORM: FormState = { status: "idle" };

export interface StudioOption { id: string; name: string }

export type DeskError = { title: string; detail: string };

export interface DeskLookupView {
  memberFirstName: string;
  rewardName: string;
  rewardTypeLabel: string;
  /** available | redeemed | expired | voided */
  status: string;
  expiresLabel: string | null;
  requiresStaffFulfillment: boolean;
  /** null = valid at every studio */
  studioRestriction: string[] | null;
}

export type DeskLookupState =
  | { kind: "idle" }
  | { kind: "error"; error: DeskError }
  | { kind: "found"; reference: string; view: DeskLookupView };

export type DeskRedeemState =
  | { kind: "idle" }
  | { kind: "error"; error: DeskError }
  | { kind: "success"; rewardName: string; studioName: string; costLabel: string; taskCreated: boolean };
