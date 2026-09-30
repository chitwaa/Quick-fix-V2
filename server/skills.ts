import type { Skill } from "../shared/types";

export const SKILLS: Skill[] = [
  { id: "plumber", name: "Plumber", icon: "droplet", base_price: 150, blurb: "Leaks, taps, toilets, blocked drains" },
  { id: "electrician", name: "Electrician", icon: "zap", base_price: 200, blurb: "Wiring, sockets, lighting, faults" },
  { id: "carpenter", name: "Carpenter", icon: "hammer", base_price: 180, blurb: "Doors, shelves, furniture repair" },
  { id: "painter", name: "Painter", icon: "roller", base_price: 160, blurb: "Interior and exterior painting" },
  { id: "mechanic", name: "Mechanic", icon: "wrench", base_price: 250, blurb: "Diagnostics, brakes, servicing" },
  { id: "welder", name: "Welder", icon: "flame", base_price: 220, blurb: "Gates, burglar bars, metalwork" },
  { id: "hvac", name: "HVAC Technician", icon: "snowflake", base_price: 300, blurb: "AC install, repair, gas refill" },
  { id: "it", name: "IT & Phone Repair", icon: "smartphone", base_price: 120, blurb: "Screens, laptops, Wi-Fi, software" },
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
