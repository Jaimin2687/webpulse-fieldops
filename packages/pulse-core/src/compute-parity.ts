import type { Asset, AssetQuery } from "./schemas.ts";

export function computeAssets(assets: readonly Asset[], query: AssetQuery, snapshotVersion: number) {
  const normalized = {
    region: query.region ?? null,
    severity: query.severity ?? null,
    minAnomalyScore: query.minAnomalyScore ?? 0,
  };
  const selected = assets.filter(asset =>
    (normalized.region === null || asset.region === normalized.region) &&
    (normalized.severity === null || asset.severity === normalized.severity) &&
    asset.anomalyScore >= normalized.minAnomalyScore,
  ).sort((a, b) => b.anomalyScore - a.anomalyScore || (a.id < b.id ? -1 : Number(a.id > b.id)));
  const histogram = [0, 0, 0, 0, 0];
  let operatingMinutes = 0;
  let failureCount = 0;
  for (const asset of selected) {
    const bin = Math.min(4, Math.floor(asset.anomalyScore / 200));
    histogram[bin] = histogram[bin]! + 1;
    operatingMinutes += asset.operatingMinutes;
    failureCount += asset.failureCount;
  }
  return {
    queryVersion: 1, snapshotVersion, query: normalized,
    assetIds: selected.map(asset => asset.id), histogram, operatingMinutes, failureCount,
    mtbfMinutes: failureCount === 0 ? null : operatingMinutes / failureCount,
  };
}

type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
// Canonicalize the finite I-JSON subset produced by the shared query. Sort
// object keys by UTF-16 code units; array order remains significant.
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("Nonfinite JSON number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as { readonly [key: string]: JsonValue };
  const fields = Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(record[key]!));
  return "{" + fields.join(",") + "}";
}
