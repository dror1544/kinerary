// The one MapLibre set-up the dashboard map (App.tsx `InteractiveMap`) and the chat's map card (chat-map.tsx) share: the raster style
// and its attribution, the lazy load of the library with its bundled worker, and the small geometry helpers. Nothing here knows about
// a pin, a place or a screen. The dashboard must behave exactly as before this file existed (interactive-map.test.tsx).
import type { StyleSpecification } from "maplibre-gl";

export function rasterMapStyle(tileUrl: string, attribution: string) {
  return {
    version: 8,
    sources: {
      raster: {
        type: "raster",
        tiles: [tileUrl],
        tileSize: 256,
        attribution,
      },
    },
    layers: [{ id: "raster", type: "raster", source: "raster" }],
  } satisfies StyleSpecification;
}

export const freeMapStyle = rasterMapStyle(
  "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  "© OpenStreetMap contributors",
);

/** The library, loaded on first use (it is a separate chunk), with the bundled worker installed. */
export async function loadMapLibre() {
  const [maplibregl, , worker] = await Promise.all([
    import("maplibre-gl"),
    import("maplibre-gl/dist/maplibre-gl.css"),
    import("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url"),
  ]);
  // v6's worker must go through Vite's worker pipeline, including its shared imports. Auto-detection points at a missing file after bundling.
  maplibregl.setWorkerUrl(worker.default);
  return maplibregl;
}

export function validCoordinates(lat: number, lng: number) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/** The south-west and north-east corners of some points, as MapLibre's `fitBounds` takes them. */
export function boundsOf(points: ReadonlyArray<{ lat: number; lng: number }>): [[number, number], [number, number]] {
  const west = Math.min(...points.map((point) => point.lng));
  const east = Math.max(...points.map((point) => point.lng));
  const south = Math.min(...points.map((point) => point.lat));
  const north = Math.max(...points.map((point) => point.lat));
  return [[west, south], [east, north]];
}
