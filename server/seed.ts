import type { User, Worker } from "../shared/types";
import type { DB } from "./store";

const BOTS: { name: string; skill: string; rating: number; jobs: number; years: number }[] = [
  { name: "John Banda", skill: "plumber", rating: 4.9, jobs: 142, years: 9 },
  { name: "Andrew Zulu", skill: "plumber", rating: 4.8, jobs: 96, years: 6 },
  { name: "Michael Phiri", skill: "electrician", rating: 4.8, jobs: 118, years: 8 },
  { name: "Joseph Tembo", skill: "electrician", rating: 4.7, jobs: 74, years: 5 },
  { name: "Brian Mwansa", skill: "carpenter", rating: 4.7, jobs: 89, years: 7 },
  { name: "Kelvin Mumba", skill: "carpenter", rating: 4.6, jobs: 51, years: 4 },
  { name: "Peter Chanda", skill: "painter", rating: 4.9, jobs: 131, years: 10 },
  { name: "Isaac Lungu", skill: "painter", rating: 4.6, jobs: 44, years: 3 },
  { name: "David Phiri", skill: "mechanic", rating: 4.6, jobs: 102, years: 12 },
  { name: "Moses Sakala", skill: "mechanic", rating: 4.8, jobs: 87, years: 8 },
  { name: "Patrick Nkhoma", skill: "welder", rating: 4.7, jobs: 63, years: 6 },
  { name: "Emmanuel Musonda", skill: "welder", rating: 4.5, jobs: 38, years: 4 },
  { name: "Chanda Mulenga", skill: "hvac", rating: 4.8, jobs: 57, years: 7 },
  { name: "Robert Daka", skill: "hvac", rating: 4.6, jobs: 41, years: 5 },
  { name: "Mwiza Kabwe", skill: "it", rating: 4.9, jobs: 210, years: 6 },
  { name: "Thandiwe Ngoma", skill: "it", rating: 4.7, jobs: 133, years: 4 },
];

export function seed(db: DB, now: number) {
  if (db.seeded) return;
  BOTS.forEach((b, i) => {
    const id = `bot_${i + 1}`;
    const user: User = {
      id,
      phone: `+26097000${String(100 + i)}`,
      full_name: b.name,
      role: "worker",
      is_phone_verified: true,
      created_at: now,
    };
    const worker: Worker = {
      user_id: id,
      bio: `${b.years} years of experience. Fast, tidy and reliable.`,
      years_experience: b.years,
      national_id_number: "000000/00/0",
      skill_ids: [b.skill],
      base_district: "Lusaka",
      verification_status: "verified",
      verified_at: now,
      is_available: true,
      wallet_balance: 0,
      average_rating: b.rating,
      total_ratings: b.jobs,
      total_jobs_completed: b.jobs,
      is_bot: true,
      docs: [],
    };
    db.users[id] = user;
    db.workers[id] = worker;
  });
  db.seeded = true;
}
