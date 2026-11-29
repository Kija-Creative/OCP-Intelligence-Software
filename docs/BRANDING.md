# Branding and naming

## Naming policy
**"OCP Intelligence" is the internal product name** (repository, documentation, engineering). Clients never see it: studio staff and members see the studio's own identity (logo, or the studio name when no logo is configured). That applies to page titles, headers, the sign-in page, the member portal, the public enrollment page, messages and links (the tracking tag in booking links is `utm_source=ocp`). `tests/e2e/layout.spec.ts` fails if the product name appears on any staff, member or public page.

## The studio logo
The OCP logo file was **not available to the build** (the studio website could not be reached and no logo exists in the accessible repositories), and no logo has been drawn or approximated. Until a real file is provided every surface shows the studio name in plain type.

To use the real logo, either:
1. **Ship it with the app (recommended):** save it as `public/brand/ocp-logo.svg` (or `.png` / `.webp`) and rebuild. It is detected at build time and becomes the default logo everywhere (sign-in, home, dashboard, member portal, enrollment page). SVG or a transparent PNG at least 400 px wide works best.
2. **Per organization, no rebuild:** Settings → Branding → *Logo*. Accepts `/brand/<file>.svg|png|webp|jpg` (a file in `public/brand/`) or a full `https://` address. Anything else is rejected. Leave it empty to show the studio name; an explicit empty value also overrides the default logo.

The logo is shown on a light chip over the brand-coloured header so a dark logo stays readable.

## Not yet branded with the logo
* **Apple Wallet pass artwork** is still a solid placeholder (colour only). Apple needs PNGs at fixed sizes (`icon` 29/58/87 px, `logo` up to 160×50 plus @2x). Supply them and wire them into `src/modules/wallet/apple.ts`; passes are not presented as functional until Apple credentials exist anyway.
* **Google Wallet** uses the configured logo automatically when it is an https address, or a `/brand/` file with an https `NEXT_PUBLIC_APP_URL` (the service must be able to fetch it).
* **Email/SMS templates** are plain text and carry the studio name, not an image.
* **Browser tab icon / PWA icon** is still the framework default; replace `src/app/favicon.ico` with the studio's mark.
* The sign-in page cannot know the organization before sign-in, so it shows the default (first-tenant) branding. Multi-studio-brand deployments would need per-host branding.
