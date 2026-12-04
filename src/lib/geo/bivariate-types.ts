/**
 * Pure client-safe bivariate vocabulary constants and index helper
 * (no `@/lib/db` or Node built-in imports).
 */
import type { MeasureType } from "@prisma/client";

export const POLICY_CLASSES = ["A", "B", "C"] as const;
export type PolicyClass = (typeof POLICY_CLASSES)[number];

export const TERTILES = [1, 2, 3] as const;
export type Tertile = (typeof TERTILES)[number];

export type BivariateCode = `${PolicyClass}${Tertile}`;

/** All nine codes, column-major (`A1, A2, A3, B1, …`), matching `MapPalette.bivariate[x][y]`. */
export const BIVARIATE_CODES: readonly BivariateCode[] = POLICY_CLASSES.flatMap((x) =>
  TERTILES.map((y) => `${x}${y}` as BivariateCode)
);

export const BASELINES = ["nation", "state"] as const;
export type Baseline = (typeof BASELINES)[number];

/** Measure types allowed on the bivariate Y axis. */
export const BIVARIATE_MEASURE_TYPES: readonly MeasureType[] = ["SURVEY_PREVALENCE", "COMPOSITE_INDEX"];

/** Sub-state scales the drill-down serves. */
export const DRILLDOWN_SCALES = ["COUNTY", "PLACE", "LEA", "TRACT", "ZCTA", "CAMPUS", "HPSA"] as const;
export type DrilldownScale = (typeof DRILLDOWN_SCALES)[number];

/** Scales the bivariate explorer accepts (state overview + drill-down scales). */
export const BIVARIATE_SCALES = ["STATE", ...DRILLDOWN_SCALES] as const;
export type BivariateScale = (typeof BIVARIATE_SCALES)[number];

export const POLICY_CLASS_LABELS: Record<PolicyClass, string> = {
  A: "Low / no coded protection",
  B: "Partial coded protection",
  C: "Strong coded protection",
};

export const TERTILE_LABELS: Record<Tertile, string> = {
  1: "Lower third",
  2: "Middle third",
  3: "Upper third",
};

export const NOT_CODED_LABEL = "Not coded";

export const BIVARIATE_REPORTED_INCIDENT_REFUSAL =
  "Reported-incident metrics (for example Clery, NIBRS or CRDC incident counts) cannot be paired with policy coding. Reported counts reflect reporting infrastructure, not where people are least safe, so a bivariate \"risk\" view would be misleading.";

export function bivariateIndex(code: BivariateCode): [number, number] {
  return [POLICY_CLASSES.indexOf(code[0] as PolicyClass), Number(code[1]) - 1];
}
