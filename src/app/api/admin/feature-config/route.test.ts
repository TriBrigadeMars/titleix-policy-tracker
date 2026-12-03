import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, findUnique, upsert } = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/db", () => ({ prisma: { appFeatureConfig: { findUnique, upsert } } }));

import { GET, PATCH } from "./route";

const user = (role: string) => ({ id: `${role}-1`, role, name: role, email: null, image: null });
const signIn = (u: unknown) => auth.mockResolvedValue(u === null ? null : { user: u });
const patch = (body: unknown) =>
  PATCH(
    new Request("http://localhost/api/admin/feature-config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  findUnique.mockResolvedValue(null);
});

describe("/api/admin/feature-config", () => {
  it("is ADMIN only", async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
    signIn(user("EDITOR"));
    expect((await GET()).status).toBe(403);
    expect((await patch({ stanceEnabled: true })).status).toBe(403);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("GET reports stored, ceiling and effective config", async () => {
    vi.stubEnv("TITLEIX_NETWORK_LAYERS", "off");
    signIn(user("ADMIN"));
    const body = await (await GET()).json();
    expect(body.stored.enabledPillars).toEqual(["title_ix"]);
    expect(body.ceiling.networkLayers).toBe(false);
    expect(body.effective.networkLayersEnabled).toBe(false);
  });

  it("PATCH stores the change but the env ceiling still caps it", async () => {
    vi.stubEnv("TITLEIX_MODULES", "ix");
    signIn(user("ADMIN"));
    upsert.mockResolvedValue({
      enabledPillars: ["title_ix", "title_vii"],
      stanceEnabled: true,
      geoEnabled: true,
      libraryEnabled: false,
      customImportsEnabled: false,
      nibrsCoverageFloor: 0.8,
    });
    const res = await patch({ enabledPillars: ["title_ix", "title_vii"], stanceEnabled: true });
    expect(res.status).toBe(200);
    expect(upsert.mock.calls[0][0].update).toMatchObject({ updatedById: "ADMIN-1" });
    const body = await res.json();
    expect(body.stored.enabledPillars).toEqual(["title_ix", "title_vii"]);
    expect(body.effective.enabledPillars).toEqual(["title_ix"]);
    expect(body.effective.stanceEnabled).toBe(false);
  });

  it("PATCH rejects invalid bodies", async () => {
    signIn(user("ADMIN"));
    expect((await patch({ enabledPillars: ["title_vi"] })).status).toBe(400);
    expect((await patch({ unknown: 1 })).status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects nibrsCoverageFloor outside 0..1 and non-finite numbers", async () => {
    signIn(user("ADMIN"));
    expect((await patch({ nibrsCoverageFloor: 1.5 })).status).toBe(400);
    expect((await patch({ nibrsCoverageFloor: -0.1 })).status).toBe(400);
    expect((await patch({ nibrsCoverageFloor: "0.8" })).status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
    // In-range values pass through, including the boundaries.
    upsert.mockResolvedValue({
      enabledPillars: ["title_ix"],
      stanceEnabled: false,
      geoEnabled: true,
      libraryEnabled: false,
      customImportsEnabled: false,
      nibrsCoverageFloor: 1,
    });
    expect((await patch({ nibrsCoverageFloor: 1 })).status).toBe(200);
    expect((await patch({ nibrsCoverageFloor: 0 })).status).toBe(200);
  });

  it("answers a sanitized 500 when the database fails", async () => {
    signIn(user("ADMIN"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    upsert.mockRejectedValue(new Error("ECONNREFUSED db internals"));
    const res = await patch({ stanceEnabled: true });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Couldn't update the feature config.");
    expect(JSON.stringify(body)).not.toContain("ECONNREFUSED");

    findUnique.mockRejectedValue(new Error("boom"));
    expect((await GET()).status).toBe(500);
    expect((await (await GET()).json()).error).toBe("Couldn't read the feature config.");
    spy.mockRestore();
  });
});
