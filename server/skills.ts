import type { Skill } from "../shared/types";

export const SKILLS: Skill[] = [
  { id: "plumber", name: "Plumber", icon: "svc-plumber", base_price: 150, blurb: "Leaks, taps, toilets, blocked drains" },
  { id: "electrician", name: "Electrician", icon: "svc-electrician", base_price: 200, blurb: "Wiring, sockets, lighting, faults" },
  { id: "carpenter", name: "Carpenter", icon: "svc-carpenter", base_price: 180, blurb: "Doors, shelves, furniture repair" },
  { id: "painter", name: "Painter", icon: "svc-painter", base_price: 160, blurb: "Interior and exterior painting" },
  { id: "welder", name: "Welder", icon: "svc-welder", base_price: 220, blurb: "Gates, burglar bars, metalwork" },
];

export const skillById = (id: string) => SKILLS.find((s) => s.id === id);

export const REQUIRED_DOCS: { type: string; label: string; required: boolean }[] = [
  { type: "nrcFront", label: "NRC / National ID - Front", required: true },
  { type: "nrcBack", label: "NRC / National ID - Back", required: true },
  { type: "certificate", label: "Professional Certificate", required: true },
  { type: "proofOfAddress", label: "Proof of Address", required: true },
  { type: "profilePhoto", label: "Profile Photo", required: true },
  { type: "license", label: "Trade / Business License", required: false },
  { type: "previousWork", label: "Previous Work", required: false },
];
