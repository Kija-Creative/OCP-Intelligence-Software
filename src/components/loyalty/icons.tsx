import { Award, Footprints, Gift, ShoppingBag, Star, Tag, Ticket } from "lucide-react";

/** Postmark-style stamp: an outer ring, a dashed inner ring and a check. Inline SVG, decorative. */
export function StampMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" focusable="false" className={className} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="16" cy="16" r="12.5" />
      <circle cx="16" cy="16" r="8.5" strokeDasharray="2.2 2.6" strokeWidth="1.6" />
      <path d="M11.2 16.4l3.3 3.3 6.4-7" />
    </svg>
  );
}

/** Icon for a reward type (decorative: the reward name is always printed next to it). */
export function RewardIcon({ type, className }: { type: string | null | undefined; className?: string }) {
  const p = { className, "aria-hidden": true, focusable: false } as const;
  switch (type) {
    case "grip_socks": return <Footprints {...p} />;
    case "guest_pass": return <Ticket {...p} />;
    case "complimentary_class": return <Award {...p} />;
    case "merchandise": return <ShoppingBag {...p} />;
    case "retail_discount": return <Tag {...p} />;
    case "custom_experience": return <Star {...p} />;
    default: return <Gift {...p} />;
  }
}

export const rewardTypeLabel = (type: string | null | undefined): string => {
  switch (type) {
    case "grip_socks": return "Grip socks";
    case "guest_pass": return "Guest pass";
    case "complimentary_class": return "Complimentary class";
    case "merchandise": return "Merchandise";
    case "retail_discount": return "Retail discount";
    case "custom_experience": return "Experience";
    default: return "Reward";
  }
};
