import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  LongitudinalSeriesView,
  LongitudinalTrendToggle,
  fetchLongitudinalSeries,
  longitudinalHref,
  sparkGeometry,
} from "./longitudinal-series";
import { GeoDetailBody } from "./geo-detail-drawer";
import { buildLongitudinalSeries, type ObservationRowInput, type ReleaseInput } from "@/lib/geo/longitudinal";
import { buildStateSummary, REPORTED_INCIDENT_NOTICE } from "@/lib/geo/queries";
import { shapeByCode } from "@/lib/geo/us-states-svg";

function rel(id: string, vintage: string, extra: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    id,
    releaseLabel: `${vintage} release`,
    vintage,
    releasedAt: new Date(`${vintage}-06-01T00:00:00Z`),
    frozenAt: null,
    isCurrent: false,
    ...extra,
  };
}

function ob(releaseId: string, p: Partial<ObservationRowInput>): ObservationRowInput {
  return {
    releaseId,
    value: null,
    ciLow: null,
    ciHigh: null,
    coverage: null,
    suppression: "NONE",
    periodStart: null,
    periodEnd: null,
    footnote: null,
    ...p,
  };
}

function series(measureType: "SURVEY_PREVALENCE" | "REPORTED_INCIDENT" = "SURVEY_PREVALENCE") {
  return buildLongitudinalSeries({
    dataset: { id: "ds", slug: "ds", name: "Synthetic", sourceAgency: "Agency", isCommunityMirror: false, provenanceNote: null },
    metric: { id: "m", code: "m", label: "Rate", unit: "%", measureType, higherIsWorse: true, interpretation: null },
    geo: { id: "STATE:08", name: "Colorado", scale: "STATE" },
    releases: [
      rel("a", "2018", { frozenAt: new Date("2025-01-14T00:00:00Z") }),
      rel("b", "2019"),
      rel("c", "2020"),
      rel("d", "2021"),
      rel("e", "2022", { isCurrent: true }),
    ],
    observations: [
      ob("a", { value: 5, ciLow: 4, ciHigh: 6 }),
      ob("b", { value: 6 }),
      ob("c", { value: 0, suppression: "SMALL_CELL" }),
      ob("d", { value: 7 }),
      // e: no observation → missing
    ],
  });
}

describe("sparkGeometry", () => {
  it("never draws a line across a suppressed or missing point", () => {
    const s = series();
    const g = sparkGeometry(s);
    // [a,b] is a line; [d] is isolated between a suppressed and a missing point.
    expect(g.lines).toHaveLength(1);
    expect(g.lines[0].split(" ")).toHaveLength(2);
    expect(g.dots.map((d) => d.index)).toEqual([3]);
    expect(g.gaps.map((x) => x.index)).toEqual([2, 4]);
    const gapX = g.gaps[0].x;
    for (const line of g.lines) {
      const xs = line.split(" ").map((pt) => Number(pt.split(",")[0]));
      // No line spans the suppressed x position.
      expect(Math.min(...xs) < gapX && Math.max(...xs) > gapX).toBe(false);
    }
  });

  it("is deterministic and finite for a flat series (min === max)", () => {
    const s = buildLongitudinalSeries({
      releases: [rel("a", "2020"), rel("b", "2021")],
      observations: [ob("a", { value: 3 }), ob("b", { value: 3 })],
      dataset: series().dataset,
      metric: series().metric,
      geo: series().geo,
    });
    const g = sparkGeometry(s);
    expect(g.lines[0]).toBe(sparkGeometry(s).lines[0]);
    expect(g.lines[0]).not.toMatch(/NaN|Infinity/);
    const ys = g.lines[0].split(" ").map((pt) => Number(pt.split(",")[1]));
    expect(ys[0]).toBe(ys[1]);
    expect(Number.isFinite(ys[0])).toBe(true);
  });

  it("handles empty and single-point series at the center of the plot", () => {
    const base = series();
    const empty = buildLongitudinalSeries({
      dataset: base.dataset,
      metric: base.metric,
      geo: base.geo,
      releases: [],
      observations: [],
    });
    expect(sparkGeometry(empty)).toEqual({ lines: [], dots: [], markers: [], gaps: [] });

    const single = buildLongitudinalSeries({
      dataset: base.dataset,
      metric: base.metric,
      geo: base.geo,
      releases: [rel("a", "2020")],
      observations: [ob("a", { value: -5 })],
    });
    expect(sparkGeometry(single)).toEqual({
      lines: [],
      dots: [{ x: 120, y: 28, index: 0 }],
      markers: [{ x: 120, y: 28, index: 0 }],
      gaps: [],
    });
  });

  it("keeps SVG coordinates finite for negative and extreme finite values", () => {
    const base = series();
    const extreme = buildLongitudinalSeries({
      dataset: base.dataset,
      metric: base.metric,
      geo: base.geo,
      releases: [rel("a", "2020"), rel("b", "2021"), rel("c", "2022")],
      observations: [
        ob("a", { value: -Number.MAX_VALUE }),
        ob("b", { value: 0 }),
        ob("c", { value: Number.MAX_VALUE }),
      ],
    });
    const g = sparkGeometry(extreme);
    expect(g.lines).toHaveLength(1);
    expect(g.lines[0]).not.toMatch(/NaN|Infinity/);
    expect(g.markers.map((m) => m.y)).toEqual([50, 28, 6]);
    for (const marker of g.markers) {
      expect(Number.isFinite(marker.x)).toBe(true);
      expect(Number.isFinite(marker.y)).toBe(true);
    }
  });

  it("does not draw a polyline for single-point islands, all-suppressed series, or leading/trailing gaps", () => {
    const allSuppressed = buildLongitudinalSeries({
      dataset: series().dataset,
      metric: series().metric,
      geo: series().geo,
      releases: [rel("a", "2020"), rel("b", "2021"), rel("c", "2022")],
      observations: [
        ob("a", { value: 1, suppression: "SMALL_CELL" }),
        ob("b", { value: 2, suppression: "PH" }),
        ob("c", { value: 3, suppression: "GQ" }),
      ],
    });
    const g0 = sparkGeometry(allSuppressed);
    expect(g0.lines).toEqual([]);
    expect(g0.dots).toEqual([]);
    expect(g0.gaps.map((x) => x.index)).toEqual([0, 1, 2]);

    const islands = buildLongitudinalSeries({
      dataset: series().dataset,
      metric: series().metric,
      geo: series().geo,
      releases: [rel("a", "2018"), rel("b", "2019"), rel("c", "2020"), rel("d", "2021"), rel("e", "2022")],
      observations: [
        ob("a", { value: 1, suppression: "SMALL_CELL" }),
        ob("b", { value: 4 }),
        ob("c", { value: 5, suppression: "NOT_REPORTED" }),
        ob("d", { value: 6 }),
        ob("e", { value: 7, suppression: "UNSTABLE" }),
      ],
    });
    const g = sparkGeometry(islands);
    expect(g.lines).toEqual([]);
    expect(g.dots.map((d) => d.index)).toEqual([1, 3]);
    expect(g.gaps.map((x) => x.index)).toEqual([0, 2, 4]);
  });
});

describe("LongitudinalSeriesView (SSR)", () => {
  it("renders separate segments, gap markers, frozen badge and an accessible table", () => {
    const html = renderToStaticMarkup(createElement(LongitudinalSeriesView, { series: series() }));
    expect(html.match(/<polyline/g)).toHaveLength(1);
    expect(html.match(/data-gap-index=/g)).toHaveLength(2);
    expect(html).toContain('role="img"');
    expect(html).toContain("shown as gaps (not connected)");
    expect(html).toContain("Frozen Jan 14, 2025");
    expect(html.match(/data-testid="frozen-badge"/g)).toHaveLength(1);
    expect(html).toContain("<caption");
    expect(html).toContain('scope="col"');
    expect(html).toContain("Suppressed (small cell)");
    expect(html).toContain("No data");
    expect(html).toContain("4%–6%");
    expect(html).toContain("Current");
    expect(html).toContain("Historical");
    // The suppressed row must not show a numeric value (in particular not 0).
    const suppressedRow = html.split('data-status="SUPPRESSED"')[1].split("</tr>")[0];
    expect(suppressedRow).not.toMatch(/>0%?</);
    expect(html).not.toContain(REPORTED_INCIDENT_NOTICE);
    expect(html).not.toContain("aria-live");
  });

  it("omits the sparkline when every release is suppressed", () => {
    const s = buildLongitudinalSeries({
      dataset: series().dataset,
      metric: series().metric,
      geo: series().geo,
      releases: [rel("a", "2020"), rel("b", "2021")],
      observations: [ob("a", { value: 0, suppression: "SMALL_CELL" }), ob("b", { value: 0, suppression: "PH" })],
    });
    const html = renderToStaticMarkup(createElement(LongitudinalSeriesView, { series: s }));
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("<polyline");
    expect(html).toContain("Suppressed (small cell)");
    expect(html.split('data-status="SUPPRESSED"')[1].split("</tr>")[0]).not.toMatch(/>0%?</);
  });

  it("shows the reported-incident notice for REPORTED_INCIDENT metrics", () => {
    const html = renderToStaticMarkup(createElement(LongitudinalSeriesView, { series: series("REPORTED_INCIDENT") }));
    expect(html).toContain("These are reported incidents, not prevalence.");
  });

  it("uses currentColor and theme utility classes only (no hard-coded colours)", () => {
    const html = renderToStaticMarkup(createElement(LongitudinalSeriesView, { series: series() }));
    expect(html).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(|hsl\(/i);
    expect(html).toContain('stroke="currentColor"');
  });
});

describe("LongitudinalTrendToggle", () => {
  it("builds an encoded API href", () => {
    expect(longitudinalHref("ds", "m", "STATE:08")).toBe("/api/geo/longitudinal?dataset=ds&metric=m&geoid=STATE%3A08");
  });

  it("renders collapsed by default without the chart", () => {
    const html = renderToStaticMarkup(createElement(LongitudinalTrendToggle, { datasetKey: "ds", metricCode: "m", geoid: "STATE:08" }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Show trend across releases");
    expect(html).not.toContain("longitudinal-series");
    expect(html).not.toContain("aria-live");
  });

  it("gives each toggle a unique aria-controls target", () => {
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(LongitudinalTrendToggle, { key: "a", datasetKey: "ds", metricCode: "m", geoid: "STATE:08" }),
        createElement(LongitudinalTrendToggle, { key: "b", datasetKey: "ds", metricCode: "m", geoid: "STATE:06" })
      )
    );
    const controls = Array.from(html.matchAll(/aria-controls="([^"]+)"/g), (match) => match[1]);
    const ids = Array.from(html.matchAll(/ id="([^"]+)"/g), (match) => match[1]);
    expect(controls).toHaveLength(2);
    expect(new Set(controls).size).toBe(2);
    expect(ids).toEqual(controls);
  });

  it("renders the series when open and multiple releases exist", () => {
    const html = renderToStaticMarkup(
      createElement(LongitudinalTrendToggle, {
        datasetKey: "ds",
        metricCode: "m",
        geoid: "STATE:08",
        initialState: { kind: "ready", series: series(), open: true },
      })
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="longitudinal-series"');
  });

  it("explains a single-release dataset instead of drawing a chart", () => {
    const one = { ...series(), points: series().points.slice(0, 1), segments: [{ indices: [0] }], gapIndices: [] };
    const html = renderToStaticMarkup(
      createElement(LongitudinalTrendToggle, {
        datasetKey: "ds",
        metricCode: "m",
        geoid: "STATE:08",
        initialState: { kind: "ready", series: one, open: true },
      })
    );
    expect(html).toContain("Only one release is available");
    expect(html).not.toContain("<svg");
  });
});

describe("fetchLongitudinalSeries abort", () => {
  it("does not surface a response after the signal is aborted", async () => {
    let settle!: (value: Response) => void;
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          settle = resolve;
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })));
        })
    );
    vi.stubGlobal("fetch", fetchMock);
    const ctrl = new AbortController();
    const pending = fetchLongitudinalSeries("ds", "m", "STATE:08", ctrl.signal);
    expect(fetchMock).toHaveBeenCalledWith("/api/geo/longitudinal?dataset=ds&metric=m&geoid=STATE%3A08", {
      credentials: "same-origin",
      signal: ctrl.signal,
    });
    ctrl.abort();
    expect(await pending).toEqual({ kind: "aborted" });
    settle(new Response(JSON.stringify({ points: [{ value: 99 }] }), { status: 200 }));
    expect(await pending).toEqual({ kind: "aborted" });
    vi.unstubAllGlobals();
  });

  it("ignores a 200 body if abort wins the race after headers", async () => {
    const ctrl = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        ctrl.abort();
        return new Response(JSON.stringify({ points: [{ value: 1 }] }), { status: 200 });
      })
    );
    expect(await fetchLongitudinalSeries("ds", "m", "STATE:08", ctrl.signal)).toEqual({ kind: "aborted" });
    vi.unstubAllGlobals();
  });
});

describe("GeoDetailBody integration", () => {
  it("offers the release-history toggle in overlay mode", () => {
    const summary = buildStateSummary({
      dataset: { id: "ds", name: "Synthetic", sourceAgency: "Agency", sourceUrl: "https://example.test", isCommunityMirror: false, provenanceNote: null },
      metric: { id: "m", code: "m", label: "Rate", unit: "%", measureType: "SURVEY_PREVALENCE", higherIsWorse: true, interpretation: null },
      release: { id: "r", releaseLabel: "2022", vintage: "2022", releasedAt: null, frozenAt: null, sourceUrl: null },
      observations: [],
    });
    const shape = shapeByCode("CO");
    if (!shape) throw new Error("CO shape missing");
    const geoRow = summary.rows.find((r) => r.code === "CO");
    const html = renderToStaticMarkup(createElement(GeoDetailBody, { shape, geoSummary: summary, geoRow }));
    expect(html).toContain("Show trend across releases");
  });
});
