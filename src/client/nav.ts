import type { LatLng } from "../../shared/types";

/** Turn-by-turn navigation on top of the public OSRM routing service (OpenStreetMap road data, no API key). */

interface OsrmStep {
  distance: number;
  name: string;
  ref?: string;
  maneuver: { type: string; modifier?: string; bearing_after?: number; exit?: number; location: [number, number] };
}
interface OsrmRoute {
  distance: number;
  duration: number;
  geometry: { coordinates: [number, number][] };
  legs: { steps: OsrmStep[] }[];
}

export interface NavStep {
  text: string;
  spoken: string;
  type: string;
  modifier?: string;
  name: string;
  at: number;
  far: boolean;
  near: boolean;
}

export interface NavState {
  progress: number;
  remaining: number;
  offRoute: boolean;
  next?: { text: string; type: string; modifier?: string; name: string; distance: number };
}

const OSRM = "https://router.project-osrm.org/route/v1/driving";

export async function fetchRoute(from: LatLng, to: LatLng): Promise<OsrmRoute | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const url = `${OSRM}/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson&steps=true&continue_straight=true`;
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const json = await res.json();
    return json.code === "Ok" && json.routes?.[0] ? (json.routes[0] as OsrmRoute) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------ wording */

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
const ORDINAL = ["", "first", "second", "third", "fourth", "fifth", "sixth"];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

const roadName = (s: OsrmStep) => (s.name || s.ref || "").trim();

export function speakDistance(m: number): string {
  if (m >= 950) {
    const km = Math.round(m / 100) / 10;
    return `${km} ${km === 1 ? "kilometre" : "kilometres"}`;
  }
  const r = m >= 300 ? Math.round(m / 100) * 100 : Math.max(50, Math.round(m / 50) * 50);
  return `${r} metres`;
}

function describe(step: OsrmStep): string {
  const { type, modifier, bearing_after, exit } = step.maneuver;
  const name = roadName(step);
  const onto = name ? ` onto ${name}` : "";
  const on = name ? ` on ${name}` : "";
  const verb: Record<string, string> = {
    left: "turn left",
    right: "turn right",
    "slight left": "bear left",
    "slight right": "bear right",
    "sharp left": "make a sharp left",
    "sharp right": "make a sharp right",
    straight: "continue straight",
    uturn: "make a U-turn",
  };
  switch (type) {
    case "depart":
      return `Head ${COMPASS[Math.round((bearing_after ?? 0) / 45) % 8]}${on}`;
    case "arrive":
      return modifier === "left" || modifier === "right" ? `Your destination is on the ${modifier}` : "You have arrived at your destination";
    case "roundabout":
    case "rotary":
      return `At the roundabout, take the ${ORDINAL[exit ?? 1] ?? `${exit}th`} exit${onto}`;
    case "fork":
      return `Keep ${modifier?.includes("left") ? "left" : "right"} at the fork${onto}`;
    case "merge":
      return `Merge${modifier?.includes("left") ? " left" : modifier?.includes("right") ? " right" : ""}${onto}`;
    case "end of road":
      return `At the end of the road, ${verb[modifier ?? "left"] ?? "turn"}${onto}`;
    case "new name":
    case "continue":
      return modifier && modifier !== "straight" && verb[modifier] ? `${cap(verb[modifier])}${onto}` : `Continue${on}`;
    default:
      return `${cap(verb[modifier ?? "straight"] ?? "continue")}${onto}`.replace("Continue straight onto", "Continue onto");
  }
}

/* ------------------------------------------------------------ geometry */

const M_LAT = 110_540;
const mLng = (lat: number) => 111_320 * Math.cos((lat * Math.PI) / 180);

function metres(a: LatLng, b: LatLng): number {
  const dx = (b.lng - a.lng) * mLng(a.lat);
  const dy = (b.lat - a.lat) * M_LAT;
  return Math.hypot(dx, dy);
}

/** Distance from p to segment a-b, and how far along the segment (metres) the closest point is. */
function project(p: LatLng, a: LatLng, b: LatLng): { dist: number; along: number } {
  const k = mLng(a.lat);
  const abx = (b.lng - a.lng) * k;
  const aby = (b.lat - a.lat) * M_LAT;
  const apx = (p.lng - a.lng) * k;
  const apy = (p.lat - a.lat) * M_LAT;
  const len2 = abx * abx + aby * aby || 1e-9;
  const t = Math.max(0, Math.min(1, (apx * abx + apy * aby) / len2));
  return { dist: Math.hypot(apx - abx * t, apy - aby * t), along: t * Math.sqrt(len2) };
}

/* ------------------------------------------------------------- session */

const FAR_M = 350;
const NEAR_M = 60;
const OFF_ROUTE_M = 70;

export class NavSession {
  readonly coords: LatLng[];
  readonly cum: number[];
  readonly total: number;
  readonly steps: NavStep[];
  private idx = 0;
  private progress = 0;
  private lastOffRoute = 0;

  constructor(
    route: OsrmRoute,
    private speak: (text: string, urgent: boolean) => void,
    private onOffRoute: () => void,
  ) {
    this.coords = route.geometry.coordinates.map(([lng, lat]) => ({ lat, lng }));
    this.cum = [0];
    for (let i = 1; i < this.coords.length; i++) this.cum.push(this.cum[i - 1] + metres(this.coords[i - 1], this.coords[i]));
    this.total = this.cum[this.cum.length - 1];

    let from = 0;
    const all: NavStep[] = route.legs[0].steps.map((s) => {
      const loc = { lat: s.maneuver.location[1], lng: s.maneuver.location[0] };
      let best = from;
      let bestD = Infinity;
      for (let i = from; i < this.coords.length; i++) {
        const d = metres(loc, this.coords[i]);
        if (d < bestD) (bestD = d), (best = i);
        else if (d > bestD + 200) break;
      }
      from = best;
      const text = describe(s);
      return {
        text,
        spoken: text,
        type: s.maneuver.type,
        modifier: s.maneuver.modifier,
        name: roadName(s),
        at: s.maneuver.type === "arrive" ? this.total : this.cum[best],
        far: false,
        near: false,
      };
    });
    // Drop tiny manoeuvres (a few metres apart, usually car-park or slip-road noise) so the voice stays calm.
    this.steps = all.filter((st, i) => {
      if (st.type === "depart" || st.type === "arrive" || i === 0) return true;
      const prev = all[i - 1];
      return st.at - prev.at >= 40 || st.at === this.total;
    });
  }

  get departText(): string {
    return this.steps.find((s) => s.type === "depart")?.text ?? "Follow the route";
  }

  /** Point on the route at the given distance (metres) from its start. */
  pointAt(m: number): LatLng {
    const d = Math.max(0, Math.min(this.total, m));
    let i = this.idx;
    while (i > 0 && this.cum[i] > d) i--;
    while (i < this.coords.length - 2 && this.cum[i + 1] < d) i++;
    const seg = this.cum[i + 1] - this.cum[i] || 1;
    const t = (d - this.cum[i]) / seg;
    const a = this.coords[i];
    const b = this.coords[i + 1] ?? a;
    return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
  }

  remainingPath(from: LatLng): LatLng[] {
    return [from, ...this.coords.slice(this.idx + 1)];
  }

  update(pos: LatLng): NavState {
    let bestI = this.idx;
    let bestD = Infinity;
    let bestAlong = 0;
    const end = Math.min(this.coords.length - 1, this.idx + 60);
    for (let i = Math.max(0, this.idx - 2); i < end; i++) {
      const r = project(pos, this.coords[i], this.coords[i + 1]);
      if (r.dist < bestD) (bestD = r.dist), (bestI = i), (bestAlong = r.along);
    }
    this.idx = bestI;
    this.progress = Math.max(this.progress, this.cum[bestI] + bestAlong);

    const offRoute = bestD > OFF_ROUTE_M;
    if (offRoute && Date.now() - this.lastOffRoute > 15_000) {
      this.lastOffRoute = Date.now();
      this.onOffRoute();
    }

    const remaining = Math.max(0, this.total - this.progress);
    const next = this.steps.find((s) => s.type !== "depart" && s.at > this.progress + 8);
    if (next) {
      const distance = next.at - this.progress;
      const prevAt = Math.max(0, ...this.steps.filter((s) => s.at < next.at).map((s) => s.at));
      const legLength = next.at - prevAt;
      if (distance <= NEAR_M && !next.near) {
        next.near = next.far = true;
        this.speak(next.spoken, true);
      } else if (distance <= FAR_M && !next.far && legLength > FAR_M + 120) {
        next.far = true;
        this.speak(`In ${speakDistance(distance)}, ${lower(next.spoken)}`, false);
      }
      return { progress: this.progress, remaining, offRoute, next: { text: next.text, type: next.type, modifier: next.modifier, name: next.name, distance } };
    }
    return { progress: this.progress, remaining, offRoute };
  }
}
