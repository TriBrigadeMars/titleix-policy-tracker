import { describe, expect, it } from "vitest";
import {
  CELL_NOTE_MAX_LENGTH,
  INSTRUMENT_NOTE_MAX_LENGTH,
  cellNoteUpsertSchema,
  formatIssues,
  instrumentCreateSchema,
  instrumentNoteCreateSchema,
  instrumentTriageSchema,
  userRoleUpdateSchema,
} from "./validation";

const valid = {
  jurisdictionId: "jur_1",
  issueTagId: "tag_1",
  body: "Covers sexual orientation and gender identity.",
};

describe("cellNoteUpsertSchema", () => {
  it("accepts a well-formed payload", () => {
    const result = cellNoteUpsertSchema.safeParse(valid);
    expect(result.success).toBe(true);
  });

  it("trims the body and the ids", () => {
    const result = cellNoteUpsertSchema.parse({
      jurisdictionId: "  jur_1  ",
      issueTagId: " tag_1 ",
      body: "  spaced  ",
    });
    expect(result).toEqual({
      jurisdictionId: "jur_1",
      issueTagId: "tag_1",
      body: "spaced",
    });
  });

  it("rejects an empty or whitespace-only body", () => {
    for (const body of ["", "   ", "\n\t"]) {
      expect(cellNoteUpsertSchema.safeParse({ ...valid, body }).success).toBe(
        false
      );
    }
  });

  it("rejects an empty id", () => {
    expect(
      cellNoteUpsertSchema.safeParse({ ...valid, jurisdictionId: "" }).success
    ).toBe(false);
    expect(
      cellNoteUpsertSchema.safeParse({ ...valid, issueTagId: "  " }).success
    ).toBe(false);
  });

  it("enforces the length cap at the boundary", () => {
    const atLimit = { ...valid, body: "x".repeat(CELL_NOTE_MAX_LENGTH) };
    const overLimit = { ...valid, body: "x".repeat(CELL_NOTE_MAX_LENGTH + 1) };

    expect(cellNoteUpsertSchema.safeParse(atLimit).success).toBe(true);
    expect(cellNoteUpsertSchema.safeParse(overLimit).success).toBe(false);
  });

  it("rejects unknown fields so a body cannot carry extra columns", () => {
    const result = cellNoteUpsertSchema.safeParse({
      ...valid,
      authorId: "attacker-controlled",
    });
    expect(result.success).toBe(false);
  });

  it("rejects missing fields", () => {
    expect(cellNoteUpsertSchema.safeParse({ body: "hi" }).success).toBe(false);
  });

  it("rejects non-string values", () => {
    expect(
      cellNoteUpsertSchema.safeParse({ ...valid, body: 123 }).success
    ).toBe(false);
    expect(
      cellNoteUpsertSchema.safeParse({ ...valid, jurisdictionId: null }).success
    ).toBe(false);
  });

  it("rejects a non-object payload", () => {
    for (const payload of [null, undefined, "string", 42, []]) {
      expect(cellNoteUpsertSchema.safeParse(payload).success).toBe(false);
    }
  });
});

describe("instrumentTriageSchema", () => {
  it("accepts a valid triage payload", () => {
    const result = instrumentTriageSchema.safeParse({
      triageStatus: "RELEVANT",
      relevanceConfidence: 95,
      issueTagIds: ["tag_1", "tag_2"],
    });
    expect(result.success).toBe(true);
  });

  it("accepts valid triage payload with triageStatus", () => {
    const result = instrumentTriageSchema.safeParse({
      triageStatus: "NOT_RELEVANT",
      relevanceConfidence: null,
      issueTagIds: [],
    });
    expect(result.success).toBe(true);
  });

  it("rejects a payload without triageStatus", () => {
    const result = instrumentTriageSchema.safeParse({
      relevanceConfidence: 50,
      issueTagIds: [],
    });
    expect(result.success).toBe(false);
  });

  it("rejects the legacy isTitleIXRelevant representation", () => {
    expect(
      instrumentTriageSchema.safeParse({
        isTitleIXRelevant: true,
        issueTagIds: [],
      }).success
    ).toBe(false);

    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        isTitleIXRelevant: true,
        issueTagIds: [],
      }).success
    ).toBe(false);
  });

  it("accepts null or omitted relevanceConfidence", () => {
    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "NOT_RELEVANT",
        relevanceConfidence: null,
        issueTagIds: [],
      }).success
    ).toBe(true);

    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "NOT_RELEVANT",
        issueTagIds: [],
      }).success
    ).toBe(true);
  });

  it("rejects confidence out of 0-100 bounds", () => {
    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        relevanceConfidence: -1,
        issueTagIds: [],
      }).success
    ).toBe(false);

    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        relevanceConfidence: 101,
        issueTagIds: [],
      }).success
    ).toBe(false);
  });

  it("rejects extra fields", () => {
    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        issueTagIds: [],
        maliciousField: "sneaky",
      }).success
    ).toBe(false);
  });

  it("caps issue tags array at 32", () => {
    const thirtyTwo = Array.from({ length: 32 }, (_, i) => `tag_${i}`);
    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        issueTagIds: thirtyTwo,
      }).success
    ).toBe(true);

    const thirtyThree = Array.from({ length: 33 }, (_, i) => `tag_${i}`);
    expect(
      instrumentTriageSchema.safeParse({
        triageStatus: "RELEVANT",
        issueTagIds: thirtyThree,
      }).success
    ).toBe(false);
  });
});

describe("instrumentNoteCreateSchema", () => {
  it("accepts valid note create payload", () => {
    const result = instrumentNoteCreateSchema.safeParse({
      instrumentId: "inst_123",
      body: "This bill touches Title IX athletics provisions.",
    });
    expect(result.success).toBe(true);
  });

  it("trims whitespace and rejects empty body", () => {
    expect(
      instrumentNoteCreateSchema.safeParse({
        instrumentId: "inst_123",
        body: "   ",
      }).success
    ).toBe(false);
  });

  it("enforces length limit", () => {
    expect(
      instrumentNoteCreateSchema.safeParse({
        instrumentId: "inst_123",
        body: "a".repeat(INSTRUMENT_NOTE_MAX_LENGTH + 1),
      }).success
    ).toBe(false);
  });

  it("rejects authorId or other unknown fields in body", () => {
    expect(
      instrumentNoteCreateSchema.safeParse({
        instrumentId: "inst_123",
        body: "Valid note",
        authorId: "attacker_id",
      }).success
    ).toBe(false);
  });
});

describe("userRoleUpdateSchema", () => {
  it("accepts valid roles", () => {
    for (const role of ["READER", "EDITOR", "ADMIN"]) {
      const result = userRoleUpdateSchema.safeParse({ role });
      expect(result.success).toBe(true);
    }
  });

  it("rejects invalid role strings", () => {
    for (const role of ["SUPERADMIN", "USER", "owner", "", "reader"]) {
      expect(userRoleUpdateSchema.safeParse({ role }).success).toBe(false);
    }
  });

  it("rejects extra fields", () => {
    expect(
      userRoleUpdateSchema.safeParse({
        role: "EDITOR",
        extraField: "not_allowed",
      }).success
    ).toBe(false);
  });

  it("rejects missing role", () => {
    expect(userRoleUpdateSchema.safeParse({}).success).toBe(false);
  });

  it("rejects non-object input", () => {
    for (const val of [null, undefined, "ADMIN", 123, []]) {
      expect(userRoleUpdateSchema.safeParse(val).success).toBe(false);
    }
  });
});

describe("formatIssues", () => {
  it("flattens issues into path/message pairs", () => {
    const result = cellNoteUpsertSchema.safeParse({ ...valid, body: "" });
    expect(result.success).toBe(false);
    if (result.success) return;

    const issues = formatIssues(result.error);
    expect(issues).toEqual([
      { path: "body", message: "Note cannot be empty" },
    ]);
  });
});

describe("instrumentTriageSchema pillar fields", () => {
  const base = { triageStatus: "RELEVANT", issueTagIds: [] };

  it("leaves pillarId optional (route defaults to title_ix)", () => {
    const parsed = instrumentTriageSchema.parse(base);
    expect(parsed.pillarId).toBeUndefined();
  });

  it("accepts pillarId, settings, stance and commentsCloseAt", () => {
    const parsed = instrumentTriageSchema.parse({
      ...base,
      pillarId: "title_vii",
      settings: ["employment", "k12", "employment"],
      stance: "RESTRICTIVE",
      commentsCloseAt: "2027-01-15",
    });
    expect(parsed).toMatchObject({
      pillarId: "title_vii",
      settings: ["employment", "k12"],
      stance: "RESTRICTIVE",
      commentsCloseAt: "2027-01-15",
    });
  });

  it("allows clearing commentsCloseAt with null", () => {
    expect(
      instrumentTriageSchema.parse({ ...base, commentsCloseAt: null }).commentsCloseAt
    ).toBeNull();
  });

  it("rejects unknown pillars, settings, stances and zone-less timestamps", () => {
    for (const extra of [
      { pillarId: "title_xx" },
      { settings: ["athletics"] },
      { stance: "NEUTRAL" },
      { commentsCloseAt: "2027-01-15T00:00:00" },
      { commentsCloseAt: "not a date" },
    ]) {
      expect(instrumentTriageSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });

  it("accepts a real calendar date and rejects an impossible one", () => {
    expect(
      instrumentTriageSchema.safeParse({ ...base, commentsCloseAt: "2027-01-15" }).success
    ).toBe(true);
    expect(
      instrumentTriageSchema.safeParse({ ...base, commentsCloseAt: "2027-02-31" }).success
    ).toBe(false);
    expect(
      instrumentTriageSchema.safeParse({
        ...base,
        commentsCloseAt: "2027-02-31T00:00:00Z",
      }).success
    ).toBe(false);
  });
});

describe("instrumentCreateSchema", () => {
  const base = {
    jurisdictionId: "jur-1",
    type: "REGULATION",
    identifier: "34 CFR 106",
    title: "Nondiscrimination on the basis of sex",
    status: "PROPOSED",
  };

  it("accepts a minimal instrument", () => {
    expect(instrumentCreateSchema.parse(base)).toMatchObject(base);
  });

  it("dedupes pillarIds and accepts per-pillar triage fields", () => {
    const parsed = instrumentCreateSchema.parse({
      ...base,
      pillarIds: ["title_ix", "title_vii", "title_ix"],
      triageStatus: "RELEVANT",
      relevanceConfidence: 80,
      stance: "PROCEDURAL",
      settings: ["postsec"],
      sourceUrl: "https://www.federalregister.gov/d/2026-00001",
    });
    expect(parsed.pillarIds).toEqual(["title_ix", "title_vii"]);
  });

  it("rejects empty pillar lists, unknown types, non-http URLs and extra fields", () => {
    for (const extra of [
      { pillarIds: [] },
      { type: "MEMO" },
      { sourceUrl: "javascript:alert(1)" },
      { triageStatus: "MAYBE" },
      { rogue: true },
    ]) {
      expect(instrumentCreateSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    }
  });
});
