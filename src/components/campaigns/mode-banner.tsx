import { Badge, ModeBadge } from "@/components/shared/ui";
import type { SendTarget } from "@/modules/campaigns/send-target";

/** Shows, on every campaign screen, whether sends go to MOCK providers and the organization's sending switch. */
export function SendingMode({ target, compact = false }: { target: SendTarget; compact?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <span className="inline-flex items-center gap-2 text-sm font-semibold">Email delivery <ModeBadge mode={target.email} /></span>
      <span className="inline-flex items-center gap-2 text-sm font-semibold">SMS delivery <ModeBadge mode={target.sms} /></span>
      <span className="inline-flex items-center gap-2 text-sm font-semibold">
        Promotional sending switch
        <Badge tone={target.promotionalSendingEnabled ? "warn" : "neutral"} title="organization_settings.promotional_sending_enabled">{target.promotionalSendingEnabled ? "ON" : "OFF"}</Badge>
      </span>
      {!compact && <span className="basis-full text-sm text-muted">{target.text}</span>}
    </div>
  );
}
