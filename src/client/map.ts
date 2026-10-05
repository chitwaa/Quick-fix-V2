import type { LatLng } from "../../shared/types";

const ll = (p: LatLng): L.LatLngExpression => [p.lat, p.lng];

/** Street map providers, in order. If one can't be reached (down, or blocked by a network filter) the next is used. */
const TILES: { url: string; attribution: string }[] = [
  { url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", attribution: "&copy; OpenStreetMap contributors" },
  { url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", attribution: "Tiles &copy; Esri" },
  { url: "https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png", attribution: "&copy; OpenStreetMap contributors, OSM France" },
];
const TILE_KEY = "qf_tiles";

function addTiles(map: L.Map, i: number) {
  const t = TILES[i];
  const layer = L.tileLayer(t.url, { maxZoom: 19, attribution: t.attribution }).addTo(map);
  if (i + 1 >= TILES.length) return;
  let loaded = 0;
  let failed = 0;
  layer.on("tileload", () => loaded++);
  layer.on("tileerror", () => {
    // Several failures before a single success: this provider is unreachable from here, so move on (and remember it).
    if (++failed < 3 || loaded > 0 || !map.hasLayer(layer)) return;
    map.removeLayer(layer);
    try {
      sessionStorage.setItem(TILE_KEY, String(i + 1));
    } catch {
      /* storage unavailable */
    }
    addTiles(map, i + 1);
  });
}

export function makeMap(el: HTMLElement, center: LatLng, zoom = 15): L.Map {
  const map = L.map(el, { zoomControl: false, attributionControl: true }).setView(ll(center), zoom);
  let start = 0;
  try {
    start = Math.min(TILES.length - 1, Math.max(0, Number(sessionStorage.getItem(TILE_KEY)) || 0));
  } catch {
    /* storage unavailable */
  }
  addTiles(map, start);
  L.control.zoom({ position: "topright" }).addTo(map);
  return map;
}

export type PinKind = "customer" | "worker" | "me" | "tech" | "techfar";

export function pinIcon(kind: PinKind): L.DivIcon {
  const inner = kind === "worker" || kind === "tech" || kind === "techfar" ? '<svg class="i" aria-hidden="true"><use href="icons.svg#wrench"/></svg>' : "";
  return L.divIcon({
    className: "",
    html: `<div class="mk mk-${kind}"><span class="mk-ring"></span><span class="mk-dot">${inner}</span></div>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22],
  });
}

/** Marker that glides smoothly between polled positions. */
export class GlideMarker {
  marker: L.Marker;
  private from: LatLng;
  private to: LatLng;
  private t0 = 0;
  private dur = 1;
  private raf = 0;

  constructor(map: L.Map, p: LatLng, kind: PinKind, draggable = false) {
    this.marker = L.marker(ll(p), { icon: pinIcon(kind), draggable, zIndexOffset: kind === "worker" ? 500 : kind === "tech" || kind === "techfar" ? 200 : 0 }).addTo(map);
    this.from = this.to = p;
  }

  get position(): LatLng {
    const m = this.marker.getLatLng();
    return { lat: m.lat, lng: m.lng };
  }

  moveTo(p: LatLng, ms = 1800) {
    cancelAnimationFrame(this.raf);
    this.from = this.position;
    this.to = p;
    this.t0 = performance.now();
    this.dur = ms;
    const step = (now: number) => {
      const k = Math.min(1, (now - this.t0) / this.dur);
      this.marker.setLatLng([this.from.lat + (this.to.lat - this.from.lat) * k, this.from.lng + (this.to.lng - this.from.lng) * k]);
      if (k < 1) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  remove() {
    cancelAnimationFrame(this.raf);
    this.marker.remove();
  }
}

export function routeLine(map: L.Map, a: LatLng, b: LatLng): L.Polyline {
  return L.polyline([ll(a), ll(b)], { color: "#2b8cf5", weight: 4, opacity: 0.9, lineCap: "round", lineJoin: "round" }).addTo(map);
}

export function fit(map: L.Map, pts: LatLng[], padBottom = 320) {
  const desktop = matchMedia("(min-width: 900px)").matches;
  map.fitBounds(L.latLngBounds(pts.map(ll)), {
    paddingTopLeft: [desktop ? 450 : 40, 90],
    paddingBottomRight: [40, desktop ? 40 : (document.getElementById("sheet")?.offsetHeight ?? padBottom) + 24],
    maxZoom: 17,
    animate: true,
  });
}

/** Centre the map on a point that stays visible beside (desktop) or above (mobile) the sheet. */
export function centerOn(map: L.Map, p: LatLng, zoom = 15) {
  map.setView(ll(p), zoom, { animate: false });
  const sheet = document.getElementById("sheet");
  if (!sheet) return;
  if (matchMedia("(min-width: 900px)").matches) map.panBy([-205, 0], { animate: false });
  else map.panBy([0, Math.round(Math.min(sheet.offsetHeight, window.innerHeight * 0.6) / 2)], { animate: false });
}

/** Pan the map just enough to keep a moving point inside the part of the screen not covered by the sheet or banner. */
export function keepInView(map: L.Map, p: LatLng, sheetHeight: number) {
  const size = map.getSize();
  const desktop = matchMedia("(min-width: 900px)").matches;
  const left = desktop ? 440 : 40;
  const top = 150;
  const bottom = size.y - (desktop ? 40 : sheetHeight + 30);
  const pt = map.latLngToContainerPoint(ll(p));
  if (pt.x > left && pt.x < size.x - 40 && pt.y > top && pt.y < bottom) return;
  const target = L.point((left + size.x - 40) / 2, (top + bottom) / 2);
  map.panBy([pt.x - target.x, pt.y - target.y], { animate: true, duration: 1.2 });
}
