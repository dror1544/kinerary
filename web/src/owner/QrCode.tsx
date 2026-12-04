import qrcode from "qrcode-generator";

/**
 * A QR code drawn in the browser, from the library's module matrix, as plain SVG rectangles. The value (an authenticator seed) never
 * leaves the page: no image service, no network call. Built element by element rather than as an HTML string, so nothing is injected.
 */
export function QrCode({ value, label }: { value: string; label: string }) {
  const qr = qrcode(0, "M");
  qr.addData(value);
  qr.make();
  const size = qr.getModuleCount();
  const quiet = 3;
  const cells: Array<[number, number]> = [];
  for (let row = 0; row < size; row += 1) for (let col = 0; col < size; col += 1) if (qr.isDark(row, col)) cells.push([row, col]);
  return (
    <svg
      role="img" aria-label={label} viewBox={`0 0 ${size + quiet * 2} ${size + quiet * 2}`} width={220} height={220}
      shapeRendering="crispEdges" style={{ background: "#fff", borderRadius: 12, border: "1px solid var(--line)" }}
    >
      {cells.map(([row, col]) => <rect key={`${row}-${col}`} x={col + quiet} y={row + quiet} width={1} height={1} fill="#10263a" />)}
    </svg>
  );
}
