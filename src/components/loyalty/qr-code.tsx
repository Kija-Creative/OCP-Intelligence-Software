import QRCode from "qrcode";

/**
 * Server-rendered QR code (inline SVG, no client JavaScript). The value is encoded as data by the
 * `qrcode` package; it is never interpolated into markup by us. Always on a white tile with a quiet
 * zone, black on white, so scanners work regardless of the organization's colours.
 */
export async function QrCode({ value, label, size = 256 }: { value: string; label: string; size?: number }) {
  const svg = await QRCode.toString(value, { type: "svg", errorCorrectionLevel: "M", margin: 2, color: { dark: "#000000", light: "#ffffff" } });
  return (
    <div role="img" aria-label={label} className="mx-auto rounded-2xl border-2 border-line bg-white p-2 shadow-sm [&>svg]:block [&>svg]:h-full [&>svg]:w-full"
      style={{ width: `min(100%, ${size}px)`, aspectRatio: "1 / 1" }}
      dangerouslySetInnerHTML={{ __html: svg }} />
  );
}
