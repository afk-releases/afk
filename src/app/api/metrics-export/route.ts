import { getMetricsExport, postMetricsExport } from "@/lib/metrics-export-route";

export const dynamic = "force-dynamic";

/** The health metrics' collector at All clients (AFK-2223): see `metrics-export-route.ts`. */
export async function GET(req: Request) {
  return getMetricsExport(req);
}

export async function POST(req: Request) {
  return postMetricsExport(req);
}
