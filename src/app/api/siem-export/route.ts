import { getSiem, postSiem } from "@/lib/siem-route";

export const dynamic = "force-dynamic";

/** The SIEM export's sink at All clients (AFK-1061): see `siem-route.ts`. */
export async function GET(req: Request) {
  return getSiem(req, { kind: "all" });
}

export async function POST(req: Request) {
  return postSiem(req, { kind: "all" });
}
