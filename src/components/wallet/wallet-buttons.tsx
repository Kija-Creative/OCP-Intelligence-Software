import { Smartphone } from "lucide-react";
import clsx from "clsx";
import { ModeBadge } from "@/components/shared/ui";
import type { WalletCapability } from "@/modules/wallet/capabilities";

/**
 * "Add to Apple Wallet" / "Add to Google Wallet". Each button is DISABLED, with the exact reason printed
 * next to it, unless walletCapabilities() reports live issuance for that platform. Nothing here signs or
 * issues a pass: when a platform is available the button simply links to the issuance route.
 */
export const WALLET_ISSUE_PATHS = { apple: "/api/wallet/apple/pass", google: "/api/wallet/google/save" } as const;

function Option({ platform, label, cap, href }: { platform: "apple" | "google"; label: string; cap: WalletCapability; href: string }) {
  const reasonId = `wallet-reason-${platform}`;
  const cls = "inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl px-4 text-lg font-extrabold";
  return (
    <li className="rounded-2xl border border-line bg-card p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-base font-bold uppercase tracking-wide text-muted">{platform === "apple" ? "Apple" : "Google"}</span>
        <ModeBadge mode={cap.available ? "live" : "preview"} />
      </div>
      {cap.available ? (
        <a href={href} aria-describedby={reasonId} className={clsx(cls, "bg-ink text-white transition-transform duration-150 active:scale-[0.98]")}>
          <Smartphone aria-hidden className="h-6 w-6" />{label}
        </a>
      ) : (
        <button type="button" disabled aria-disabled="true" aria-describedby={reasonId} className={clsx(cls, "cursor-not-allowed border-2 border-dashed border-[#9b968a] bg-[#ebe8df] text-muted")}>
          <Smartphone aria-hidden className="h-6 w-6" />{label}
        </button>
      )}
      <p id={reasonId} className="mt-2 text-base"><span className="font-bold">{cap.available ? "Available: " : "Not available: "}</span>{cap.reason}</p>
    </li>
  );
}

export function WalletButtons({ apple, google }: { apple: WalletCapability; google: WalletCapability }) {
  return (
    <ul className="space-y-3" aria-label="Add your card to a phone wallet">
      <Option platform="apple" label="Add to Apple Wallet" cap={apple} href={WALLET_ISSUE_PATHS.apple} />
      <Option platform="google" label="Add to Google Wallet" cap={google} href={WALLET_ISSUE_PATHS.google} />
    </ul>
  );
}
