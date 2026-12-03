import { z } from "zod";

const nonnegativeInt = z.int().nonnegative();
export const SeveritySchema = z.enum(["low", "medium", "high", "critical"]);
export const AssetSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/),
  name: z.string().min(1).max(160),
  type: z.enum(["transformer", "substation", "turbine"]),
  region: z.string().min(1).max(64),
  severity: SeveritySchema,
  anomalyScore: nonnegativeInt.max(1000),
  latitudeE6: z.int().min(-90_000_000).max(90_000_000),
  longitudeE6: z.int().min(-180_000_000).max(180_000_000),
  operatingMinutes: nonnegativeInt.max(1_000_000_000),
  failureCount: nonnegativeInt.max(1_000_000),
  incidentCount: nonnegativeInt.optional(),
  maintenanceHistory: z.array(z.string().min(1).max(256)).max(64),
});
export type Asset = z.infer<typeof AssetSchema>;
export const AssetQuerySchema = z.strictObject({
  region: AssetSchema.shape.region.optional(),
  severity: SeveritySchema.optional(),
  minAnomalyScore: AssetSchema.shape.anomalyScore.optional(),
});
export type AssetQuery = z.infer<typeof AssetQuerySchema>;

// One event per closed observation bucket. Only probe results contribute to
// consecutive failure and recovery counters. Other request outcomes feed loss.
export const ObservationSchema = z.strictObject({
  atMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER),
  rttMs: z.number().nonnegative().max(300_000).optional(),
  bps: z.number().nonnegative().max(1e15).optional(),
  // "error" is an uncached transport failure before HTTP response.
  probe: z.enum(["success", "timeout", "error"]).optional(),
  // The producer excludes application rejections, user cancellations and
  // duplicates. These are the latest distinct completed network attempts.
  outcomes: z.array(z.enum(["success", "failure"])).min(1).max(10).optional(),
  slowConnectionHint: z.boolean().optional(),
}).refine(s => (s.probe === "success") === (s.rttMs !== undefined), {
  message: "A successful probe requires its measured RTT",
}).refine(s => s.probe !== undefined || s.bps !== undefined || s.outcomes !== undefined, {
  message: "A bucket must contain measured evidence",
});
export type Observation = z.infer<typeof ObservationSchema>;
