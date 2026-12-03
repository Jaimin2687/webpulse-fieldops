import { expect, it } from "vitest";
import { AssetQuerySchema, AssetSchema, canonicalJson, computeAssets, type Asset } from "../src/index.ts";

function asset(id: string, anomalyScore: number): Asset {
  return AssetSchema.parse({
    id, name: id, type: "transformer", region: "east", severity: "medium", anomalyScore,
    latitudeE6: 10, longitudeE6: -20, operatingMinutes: 50, failureCount: 2, maintenanceHistory: [],
  });
}

it("preserves inputs, sorts ties by ASCII ID and aggregates fixed histogram edges", () => {
  const assets = [asset("A",200),asset("b",999),asset("a",999),asset("c",1000),asset("d",0),asset("e",400),asset("f",600)];
  const result = computeAssets(assets,{},7);
  expect(result.assetIds).toEqual(["c","a","b","f","e","A","d"]);
  expect(assets[0]?.id).toBe("A");
  expect(result.histogram).toEqual([1,1,1,1,3]);
  expect(result.mtbfMinutes).toBe(25);
  expect(canonicalJson(computeAssets(assets.toReversed(),{},7))).toBe(canonicalJson(result));
});
it("normalizes and applies all query constraints including empty and zero-failure subsets", () => {
  const base = asset("a",100);
  const assets:Asset[] = [base,{...base,id:"b",severity:"low"}, {...base,id:"c",region:"west"},
    {...base,id:"d",anomalyScore:5}, {...base,id:"e",failureCount:0}];
  const query = AssetQuerySchema.parse({region:"east",severity:"medium",minAnomalyScore:50});
  expect(computeAssets(assets,query,4).assetIds).toEqual(["a","e"]);
  expect(computeAssets([],{},4).mtbfMinutes).toBeNull();
  expect(computeAssets([assets[4]!],{},5).mtbfMinutes).toBeNull();
  expect(canonicalJson({z:true,a:[null,"line\n",2]})).toBe('{"a":[null,"line\\n",2],"z":true}');
  expect(()=>canonicalJson(Infinity)).toThrow();
  expect(()=>AssetSchema.parse({...base,anomalyScore:1001})).toThrow();
  expect(()=>AssetQuerySchema.parse({minAnomalyScore:-1})).toThrow();
});
