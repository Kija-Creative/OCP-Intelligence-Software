import type { Channel } from "./policy";

/** Variables available to templates. Anything else is a template error (no silent blanks). */
export const TEMPLATE_VARIABLES = [
  "first_name", "instructor_name", "class_name", "studio_name", "class_time", "class_day", "booking_link",
  "spots_left", "bonus_text", "reward_name", "stamps_to_next_reward", "business_name",
] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

const VAR = /\{\{\s*([a-z_]+)\s*\}\}/g;

export function templateVariables(body: string): string[] {
  return [...new Set([...body.matchAll(VAR)].map((m) => m[1]))];
}

export function validateTemplate(body: string, subject?: string | null): { ok: true } | { ok: false; unknown: string[] } {
  const used = [...templateVariables(body), ...(subject ? templateVariables(subject) : [])];
  const unknown = used.filter((v) => !(TEMPLATE_VARIABLES as readonly string[]).includes(v));
  return unknown.length ? { ok: false, unknown } : { ok: true };
}

export class TemplateRenderError extends Error {}

/** Parameter substitution: no per-message AI inference. Missing values fail loudly. */
export function renderTemplate(body: string, vars: Partial<Record<TemplateVariable, string>>): string {
  return body.replace(VAR, (_m, name: string) => {
    const v = (vars as Record<string, string | undefined>)[name];
    if (v === undefined || v === "") throw new TemplateRenderError(`Missing value for {{${name}}}`);
    return v;
  });
}

export interface Footer {
  businessName: string;
  mailingAddress: string;
  supportEmail: string;
  unsubscribeUrl?: string;
}

/** Every message carries valid business identification and an opt-out. */
export function appendFooter(channel: Channel, body: string, f: Footer): string {
  if (channel === "sms") return `${body}\n${f.businessName}. Reply STOP to opt out.`;
  const lines = [body, "", `— ${f.businessName}`, f.mailingAddress, `Questions: ${f.supportEmail}`];
  if (f.unsubscribeUrl) lines.push(`Unsubscribe: ${f.unsubscribeUrl}`);
  return lines.join("\n");
}

export const DEFAULT_TEMPLATES: { key: string; channel: Channel; kind: "promotional" | "transactional"; name: string; subject?: string; body: string }[] = [
  {
    key: "win_back", channel: "email", kind: "promotional", name: "Win-back (email)",
    subject: "We saved you a spot, {{first_name}}",
    body: "Hey {{first_name}}, we haven't seen you at {{business_name}} lately. We've got a spot in {{instructor_name}}'s {{class_name}} at {{studio_name}} on {{class_day}} at {{class_time}}. Come get your next stamp: {{booking_link}}",
  },
  {
    key: "win_back", channel: "sms", kind: "promotional", name: "Win-back (SMS)",
    body: "Hey {{first_name}}, we haven't seen you at OCP lately. Spot open in {{instructor_name}}'s {{class_name}} at {{studio_name}}, {{class_day}} {{class_time}}. Come get your next stamp: {{booking_link}}",
  },
  {
    key: "quiet_class", channel: "email", kind: "promotional", name: "Quiet class: bonus stamps (email)",
    subject: "{{bonus_text}} in {{class_name}} {{class_day}}",
    body: "Hi {{first_name}}, {{instructor_name}}'s {{class_name}} at {{studio_name}} ({{class_day}}, {{class_time}}) has {{spots_left}} spots open. Book it and attend to earn {{bonus_text}}. {{booking_link}}",
  },
  {
    key: "quiet_class", channel: "sms", kind: "promotional", name: "Quiet class: bonus stamps (SMS)",
    body: "{{first_name}}, {{class_name}} at {{studio_name}} {{class_day}} {{class_time}} has spots open. Attend to earn {{bonus_text}}: {{booking_link}}",
  },
  {
    key: "last_minute_vacancy", channel: "sms", kind: "promotional", name: "Last-minute opening (SMS)",
    body: "{{first_name}}, a spot just opened in {{class_name}} at {{studio_name}}, {{class_day}} {{class_time}}. Fill it and earn {{bonus_text}}: {{booking_link}}",
  },
  {
    key: "last_minute_vacancy", channel: "email", kind: "promotional", name: "Last-minute opening (email)",
    subject: "A spot just opened in {{class_name}} {{class_day}}",
    body: "Hi {{first_name}}, a spot just opened in {{instructor_name}}'s {{class_name}} at {{studio_name}} ({{class_day}}, {{class_time}}). Book it and attend to earn {{bonus_text}}. {{booking_link}}",
  },
];
