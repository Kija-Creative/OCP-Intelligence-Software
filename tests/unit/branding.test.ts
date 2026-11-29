import { describe, expect, it } from "vitest";
import { publicLogoUrl, safeLogoUrl, withCampaignParams } from "@/lib/security/urls";
import { brandingSchema } from "@/modules/settings/schemas";

const valid = { name: "Oak Cliff Pilates", shortName: "OCP", supportEmail: "hello@example.test", scheduleUrl: "", membershipUrl: "", termsUrl: "", primaryColor: "#1b3a2f", accentColor: "#e8b04a", inkColor: "#0f1713" };

describe("safeLogoUrl", () => {
  it("accepts a file shipped in public/brand and an https image address", () => {
    expect(safeLogoUrl("/brand/ocp-logo.svg")).toBe("/brand/ocp-logo.svg");
    expect(safeLogoUrl("/brand/OCP_logo-2.PNG")).toBe("/brand/OCP_logo-2.PNG");
    expect(safeLogoUrl("https://cdn.example.com/logo.webp")).toBe("https://cdn.example.com/logo.webp");
  });

  it.each([
    null, undefined, "", "   ",
    "javascript:alert(1)", "data:image/svg+xml;base64,AAAA", "http://cdn.example.com/logo.png", "ftp://cdn.example.com/logo.png",
    "//evil.example.com/logo.png", "/brand/../secret.png", "/brand/sub/dir.png", "/other/logo.png", "/brand/logo.exe", "/brand/logo.svg?x=1",
    "https://user:pass@cdn.example.com/logo.png", "https://localhost/logo.png", "logo.png",
  ])("rejects %s", (v) => {
    expect(safeLogoUrl(v as string | null | undefined)).toBeNull();
  });
});

describe("branding settings schema (logo)", () => {
  it("allows an empty logo (the studio name is shown instead) and a safe one", () => {
    expect(brandingSchema.safeParse({ ...valid, logoUrl: "" }).success).toBe(true);
    expect(brandingSchema.safeParse({ ...valid, logoUrl: "/brand/ocp-logo.svg" }).success).toBe(true);
    expect(brandingSchema.safeParse({ ...valid, logoUrl: "https://cdn.example.com/ocp.png" }).success).toBe(true);
  });

  it("rejects anything that could inject a scheme or path", () => {
    for (const logoUrl of ["javascript:alert(1)", "//evil.example.com/x.png", "/brand/../x.png", "http://cdn.example.com/x.png"]) {
      expect(brandingSchema.safeParse({ ...valid, logoUrl }).success, logoUrl).toBe(false);
    }
  });
});

describe("links sent to members", () => {
  it("never carry the internal product name", () => {
    const url = withCampaignParams("https://www.oakcliffpilates.com/schedule", { campaignId: "c1", recipientId: "r1" });
    expect(url).not.toMatch(/intelligence/i);
    expect(new URL(url).searchParams.get("utm_source")).toBe("ocp");
  });
});

describe("publicLogoUrl (for services that fetch the logo, e.g. Google Wallet)", () => {
  it("resolves a /brand/ file against an https app URL and passes https logos through", () => {
    expect(publicLogoUrl("/brand/ocp-logo.png", "https://app.example.com")).toBe("https://app.example.com/brand/ocp-logo.png");
    expect(publicLogoUrl("https://cdn.example.com/a.png", undefined)).toBe("https://cdn.example.com/a.png");
  });
  it("returns null when it cannot be fetched from the internet", () => {
    expect(publicLogoUrl("/brand/ocp-logo.png", "http://localhost:3000")).toBeNull();
    expect(publicLogoUrl("/brand/ocp-logo.png", undefined)).toBeNull();
    expect(publicLogoUrl("javascript:alert(1)", "https://app.example.com")).toBeNull();
  });
});
