/** Result of a server action, shown to the person who triggered it. Plain data: safe to send to the browser. */
export interface ActionState {
  ok: boolean;
  /** One short sentence. Never contains message bodies, contact details or secrets. */
  message: string;
  details?: string[];
  /** Server-side validation problems keyed by form field path (e.g. "weights.recency"). */
  fieldErrors?: Record<string, string>;
}

/** Server-rendered template preview for the template editor. */
export interface TemplatePreviewResult {
  ok: boolean;
  /** Blocking problems (unknown variables, wrong channel fields). The version cannot be saved while any exist. */
  errors: string[];
  warnings: string[];
  subject?: string;
  body?: string;
  characters?: number;
  smsSegments?: number;
}
