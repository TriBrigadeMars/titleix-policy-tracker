/**
 * Static SSR geometry for the national overview map.
 *
 * A stylized-geographic hex-tile cartogram: every state, DC, Puerto Rico and
 * the four island territories is one equal-area hexagon placed roughly where it
 * sits on an Albers USA projection. Equal areas avoid the "big empty states
 * dominate" bias of choropleths and keep small Northeastern states clickable
 * (WCAG 2.5.8 target size). Territories, and the federal tile used by the
 * policy-count mode, sit in labelled inset frames that are not to scale.
 *
 * Pure data: no network, no client JS. Paths are generated once at module load.
 */

export type GeoShapeKind = "state" | "district" | "territory" | "federal";

export interface GeoShape {
  /** USPS / jurisdiction code (`CA`, `PR`, `US`). */
  code: string;
  /** Census FIPS state code, or null for the federal tile. */
  fips: string | null;
  /** Canonical `GeoUnit.id` (`STATE:06`); `US` for the federal tile. */
  geoId: string;
  name: string;
  kind: GeoShapeKind;
  /** SVG path in the map's viewBox coordinates. */
  path: string;
  /** Label anchor point (hexagon centre). */
  centroid: { x: number; y: number };
  /** Inset frame the shape belongs to, if any. */
  inset: "territories" | "federal" | null;
}

export interface GeoInsetFrame {
  id: "territories" | "federal";
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface StateRecord {
  code: string;
  fips: string | null;
  name: string;
  kind: GeoShapeKind;
}

/** All 50 states + DC + PR + VI, GU, AS, MP, with Census FIPS codes. */
export const US_STATE_RECORDS: readonly StateRecord[] = [
  { code: "AL", fips: "01", name: "Alabama", kind: "state" },
  { code: "AK", fips: "02", name: "Alaska", kind: "state" },
  { code: "AZ", fips: "04", name: "Arizona", kind: "state" },
  { code: "AR", fips: "05", name: "Arkansas", kind: "state" },
  { code: "CA", fips: "06", name: "California", kind: "state" },
  { code: "CO", fips: "08", name: "Colorado", kind: "state" },
  { code: "CT", fips: "09", name: "Connecticut", kind: "state" },
  { code: "DE", fips: "10", name: "Delaware", kind: "state" },
  { code: "DC", fips: "11", name: "District of Columbia", kind: "district" },
  { code: "FL", fips: "12", name: "Florida", kind: "state" },
  { code: "GA", fips: "13", name: "Georgia", kind: "state" },
  { code: "HI", fips: "15", name: "Hawaii", kind: "state" },
  { code: "ID", fips: "16", name: "Idaho", kind: "state" },
  { code: "IL", fips: "17", name: "Illinois", kind: "state" },
  { code: "IN", fips: "18", name: "Indiana", kind: "state" },
  { code: "IA", fips: "19", name: "Iowa", kind: "state" },
  { code: "KS", fips: "20", name: "Kansas", kind: "state" },
  { code: "KY", fips: "21", name: "Kentucky", kind: "state" },
  { code: "LA", fips: "22", name: "Louisiana", kind: "state" },
  { code: "ME", fips: "23", name: "Maine", kind: "state" },
  { code: "MD", fips: "24", name: "Maryland", kind: "state" },
  { code: "MA", fips: "25", name: "Massachusetts", kind: "state" },
  { code: "MI", fips: "26", name: "Michigan", kind: "state" },
  { code: "MN", fips: "27", name: "Minnesota", kind: "state" },
  { code: "MS", fips: "28", name: "Mississippi", kind: "state" },
  { code: "MO", fips: "29", name: "Missouri", kind: "state" },
  { code: "MT", fips: "30", name: "Montana", kind: "state" },
  { code: "NE", fips: "31", name: "Nebraska", kind: "state" },
  { code: "NV", fips: "32", name: "Nevada", kind: "state" },
  { code: "NH", fips: "33", name: "New Hampshire", kind: "state" },
  { code: "NJ", fips: "34", name: "New Jersey", kind: "state" },
  { code: "NM", fips: "35", name: "New Mexico", kind: "state" },
  { code: "NY", fips: "36", name: "New York", kind: "state" },
  { code: "NC", fips: "37", name: "North Carolina", kind: "state" },
  { code: "ND", fips: "38", name: "North Dakota", kind: "state" },
  { code: "OH", fips: "39", name: "Ohio", kind: "state" },
  { code: "OK", fips: "40", name: "Oklahoma", kind: "state" },
  { code: "OR", fips: "41", name: "Oregon", kind: "state" },
  { code: "PA", fips: "42", name: "Pennsylvania", kind: "state" },
  { code: "RI", fips: "44", name: "Rhode Island", kind: "state" },
  { code: "SC", fips: "45", name: "South Carolina", kind: "state" },
  { code: "SD", fips: "46", name: "South Dakota", kind: "state" },
  { code: "TN", fips: "47", name: "Tennessee", kind: "state" },
  { code: "TX", fips: "48", name: "Texas", kind: "state" },
  { code: "UT", fips: "49", name: "Utah", kind: "state" },
  { code: "VT", fips: "50", name: "Vermont", kind: "state" },
  { code: "VA", fips: "51", name: "Virginia", kind: "state" },
  { code: "WA", fips: "53", name: "Washington", kind: "state" },
  { code: "WV", fips: "54", name: "West Virginia", kind: "state" },
  { code: "WI", fips: "55", name: "Wisconsin", kind: "state" },
  { code: "WY", fips: "56", name: "Wyoming", kind: "state" },
  { code: "AS", fips: "60", name: "American Samoa", kind: "territory" },
  { code: "GU", fips: "66", name: "Guam", kind: "territory" },
  { code: "MP", fips: "69", name: "Northern Mariana Islands", kind: "territory" },
  { code: "PR", fips: "72", name: "Puerto Rico", kind: "territory" },
  { code: "VI", fips: "78", name: "U.S. Virgin Islands", kind: "territory" },
];

/**
 * Hex grid placement (row, col) for the 50 states + DC. Odd rows are offset
 * half a hexagon to the right (pointy-top "odd-r" layout).
 */
const HEX_LAYOUT: Record<string, [number, number]> = {
  AK: [0, 0], ME: [0, 11],
  WI: [1, 6], VT: [1, 10], NH: [1, 11],
  WA: [2, 1], ID: [2, 2], MT: [2, 3], ND: [2, 4], MN: [2, 5], IL: [2, 6], MI: [2, 7], NY: [2, 9], MA: [2, 10],
  OR: [3, 1], NV: [3, 2], WY: [3, 3], SD: [3, 4], IA: [3, 5], IN: [3, 6], OH: [3, 7], PA: [3, 8], NJ: [3, 9], CT: [3, 10], RI: [3, 11],
  CA: [4, 1], UT: [4, 2], CO: [4, 3], NE: [4, 4], MO: [4, 5], KY: [4, 6], WV: [4, 7], VA: [4, 8], MD: [4, 9], DE: [4, 10],
  AZ: [5, 2], NM: [5, 3], KS: [5, 4], AR: [5, 5], TN: [5, 6], NC: [5, 7], SC: [5, 8], DC: [5, 9],
  OK: [6, 4], LA: [6, 5], MS: [6, 6], AL: [6, 7], GA: [6, 8],
  HI: [7, 0], TX: [7, 4], FL: [7, 9],
};

/** Hexagon circumradius in viewBox units. */
export const HEX_RADIUS = 30;
const HEX_W = Math.sqrt(3) * HEX_RADIUS;
const ROW_H = 1.5 * HEX_RADIUS;
const MARGIN = 8;

const MAIN_COLS = 12;
const MAIN_ROWS = 8;
const MAIN_WIDTH = MARGIN * 2 + HEX_W * (MAIN_COLS + 0.5);
const MAIN_HEIGHT = MARGIN * 2 + ROW_H * (MAIN_ROWS - 1) + HEX_RADIUS * 2;

const INSET_TOP = MAIN_HEIGHT + 20;
const INSET_HEIGHT = HEX_RADIUS * 2 + 34;
const TERRITORY_ORDER = ["PR", "VI", "GU", "MP", "AS"] as const;

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Pointy-top hexagon path centred on (cx, cy). */
export function hexPath(cx: number, cy: number, r = HEX_RADIUS): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i - 90);
    pts.push(`${round(cx + r * Math.cos(angle))},${round(cy + r * Math.sin(angle))}`);
  }
  return `M${pts.join("L")}Z`;
}

function hexCenter(row: number, col: number): { x: number; y: number } {
  const offset = row % 2 === 1 ? HEX_W / 2 : 0;
  return {
    x: round(MARGIN + HEX_W / 2 + col * HEX_W + offset),
    y: round(MARGIN + HEX_RADIUS + row * ROW_H),
  };
}

const TERRITORY_FRAME: GeoInsetFrame = {
  id: "territories",
  label: "Territories (inset, not to scale)",
  x: MARGIN,
  y: INSET_TOP,
  width: round(HEX_W * TERRITORY_ORDER.length + 24),
  height: INSET_HEIGHT,
};

const FEDERAL_FRAME: GeoInsetFrame = {
  id: "federal",
  label: "Federal",
  x: round(MAIN_WIDTH - MARGIN - (HEX_W + 24)),
  y: INSET_TOP,
  width: round(HEX_W + 24),
  height: INSET_HEIGHT,
};

export const MAP_INSET_FRAMES: readonly GeoInsetFrame[] = [TERRITORY_FRAME, FEDERAL_FRAME];

export const MAP_VIEWBOX = {
  width: round(MAIN_WIDTH),
  height: round(INSET_TOP + INSET_HEIGHT + MARGIN),
};

export function geoIdForFips(fips: string): string {
  return `STATE:${fips}`;
}

function buildShapes(): GeoShape[] {
  const shapes: GeoShape[] = [];
  for (const rec of US_STATE_RECORDS) {
    let centroid: { x: number; y: number };
    let inset: GeoShape["inset"] = null;
    const grid = HEX_LAYOUT[rec.code];
    if (grid) {
      centroid = hexCenter(grid[0], grid[1]);
    } else {
      const idx = TERRITORY_ORDER.indexOf(rec.code as (typeof TERRITORY_ORDER)[number]);
      if (idx < 0) throw new Error(`No map placement for ${rec.code}`);
      centroid = {
        x: round(TERRITORY_FRAME.x + 12 + HEX_W / 2 + idx * HEX_W),
        y: round(INSET_TOP + 24 + HEX_RADIUS),
      };
      inset = "territories";
    }
    shapes.push({
      code: rec.code,
      fips: rec.fips,
      geoId: geoIdForFips(rec.fips!),
      name: rec.name,
      kind: rec.kind,
      path: hexPath(centroid.x, centroid.y),
      centroid,
      inset,
    });
  }
  const fed = {
    x: round(FEDERAL_FRAME.x + FEDERAL_FRAME.width / 2),
    y: round(INSET_TOP + 24 + HEX_RADIUS),
  };
  shapes.push({
    code: "US",
    fips: null,
    geoId: "US",
    name: "United States (Federal)",
    kind: "federal",
    path: hexPath(fed.x, fed.y),
    centroid: fed,
    inset: "federal",
  });
  return shapes;
}

/** Every shape on the map, in FIPS order with the federal tile last. */
export const US_MAP_SHAPES: readonly GeoShape[] = buildShapes();

const BY_CODE = new Map(US_MAP_SHAPES.map((s) => [s.code, s]));
const BY_GEO_ID = new Map(US_MAP_SHAPES.map((s) => [s.geoId, s]));

export function shapeByCode(code: string): GeoShape | undefined {
  return BY_CODE.get(code.toUpperCase());
}

export function shapeByGeoId(geoId: string): GeoShape | undefined {
  return BY_GEO_ID.get(geoId);
}

/**
 * Resolves a `?sel=` value to a shape. Accepts the canonical geo id
 * (`STATE:06`), a USPS code (`CA`) or `US`; anything else is ignored.
 */
export function resolveSelection(sel: string | null | undefined): GeoShape | undefined {
  if (!sel) return undefined;
  const value = sel.trim();
  if (value.length > 16) return undefined;
  return shapeByGeoId(value.toUpperCase()) ?? shapeByCode(value);
}
