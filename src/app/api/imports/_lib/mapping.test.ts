import { describe, expect, it } from "vitest";

import { inferDataType, readMappingEnvelope } from "./mapping";

describe("inferDataType", () => {
  it("never infers a leading-zero FIPS / ZCTA string as number", () => {
    expect(inferDataType(["06037", "36061"])).toBe("string");
    expect(inferDataType(["02138", "02134"])).toBe("string");
  });

  it("still infers a true numeric column as number", () => {
    expect(inferDataType(["1.5", "2", "3"])).toBe("number");
  });
});

describe("readMappingEnvelope", () => {
  it("aliases zeroPadRecoveredCount onto zeroPadRecoveries", () => {
    const envelope = readMappingEnvelope({
      detection: { geoKind: "COUNTY", geoColumn: "fips", zeroPadRecoveredCount: 4 },
    });
    expect(envelope.detection).toMatchObject({
      zeroPadRecoveries: 4,
      zeroPadRecoveredCount: 4,
    });
  });
});
