import { z } from "zod";

import { PILLAR_IDS } from "./ingest/pillar-rules";
import { ALL_ROLES } from "./roles";
import {
  INSTRUMENT_STATUS_VALUES,
  INSTRUMENT_TYPE_VALUES,
  type InstrumentStatusValue,
  type InstrumentTypeValue,
} from "./view-state";

/**
 * Cell notes are the first endpoint that accepts a request body, so this is the
 * first place input validation matters. Everything downstream of here (Prisma)
 * is parameterized, so the concerns are shape and size rather than injection:
 * reject unknown fields, cap the body, and fail with a 400 before any query.
 */

export const CELL_NOTE_MAX_LENGTH = 10_000;
export const INSTRUMENT_NOTE_MAX_LENGTH = 10_000;

const idSchema = z.string().trim().min(1).max(64);

export const cellNoteUpsertSchema = z.strictObject({
  jurisdictionId: idSchema,
  issueTagId: idSchema,
  body: z
    .string()
    .trim()
    .min(1, "Note cannot be empty")
    .max(
      CELL_NOTE_MAX_LENGTH,
      `Note cannot exceed ${CELL_NOTE_MAX_LENGTH} characters`
    ),
});

export type CellNoteUpsertInput = z.infer<typeof cellNoteUpsertSchema>;

export const PILLAR_ID_VALUES = PILLAR_IDS;
export const INSTRUMENT_SETTING_VALUES = ["k12", "postsec", "employment"] as const;
export const POLICY_STANCE_VALUES = [
  "PROTECTIVE",
  "RESTRICTIVE",
  "PROCEDURAL",
  "UNCODED",
] as const;
export const TRIAGE_STATUS_VALUES = ["UNREVIEWED", "RELEVANT", "NOT_RELEVANT"] as const;

const pillarIdSchema = z.enum(PILLAR_IDS);
const triageStatusSchema = z.enum(TRIAGE_STATUS_VALUES);
const confidenceSchema = z
  .number()
  .int()
  .min(0, "Confidence must be between 0 and 100")
  .max(100, "Confidence must be between 0 and 100")
  .nullable()
  .optional();
const settingsSchema = z
  .array(z.enum(INSTRUMENT_SETTING_VALUES))
  .max(INSTRUMENT_SETTING_VALUES.length)
  .transform((values) => [...new Set(values)]);
const stanceSchema = z.enum(POLICY_STANCE_VALUES);
const ISO_DATE_OR_INSTANT =
  /^\d{4}-\d{2}-\d{2}(T.*(Z|[+-]\d{2}:?\d{2}))?$/;

/** True when the YYYY-MM-DD prefix is a real calendar date (rejects 2027-02-31). */
function hasRealCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/** ISO-8601 timestamp (offset required) or date; `null` clears it. */
const dateTimeSchema = z
  .string()
  .trim()
  .max(40)
  .refine((value) => ISO_DATE_OR_INSTANT.test(value), "Use an ISO-8601 date or a timestamp with a time zone")
  .refine((value) => hasRealCalendarDate(value), "Invalid calendar date")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date");
const issueTagIdsSchema = z
  .array(idSchema)
  .max(32, "At most 32 issue tags may be attached");

/**
 * Per-pillar triage PATCH. `pillarId` defaults to `title_ix`; `issueTagIds`
 * replaces only that pillar's tags. `settings` / `commentsCloseAt` are
 * instrument-level; `stance` is per pillar.
 */
export const instrumentTriageSchema = z.strictObject({
  pillarId: pillarIdSchema.optional(),
  triageStatus: triageStatusSchema,
  relevanceConfidence: confidenceSchema,
  issueTagIds: issueTagIdsSchema,
  settings: settingsSchema.optional(),
  stance: stanceSchema.optional(),
  commentsCloseAt: dateTimeSchema.nullable().optional(),
});

export type InstrumentTriageInput = z.infer<typeof instrumentTriageSchema>;

/**
 * Manual instrument creation (`POST /api/instruments`). One `InstrumentPillar`
 * row is created per `pillarIds` entry (default `["title_ix"]`) carrying the
 * given triage / confidence / stance.
 */
export const instrumentCreateSchema = z.strictObject({
  jurisdictionId: idSchema,
  type: z.enum(INSTRUMENT_TYPE_VALUES as [InstrumentTypeValue, ...InstrumentTypeValue[]]),
  identifier: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(1000),
  status: z.enum(
    INSTRUMENT_STATUS_VALUES as [InstrumentStatusValue, ...InstrumentStatusValue[]]
  ),
  sourceUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().optional(),
  rawSummary: z.string().trim().max(20_000).nullable().optional(),
  introducedAt: dateTimeSchema.nullable().optional(),
  passedAt: dateTimeSchema.nullable().optional(),
  effectiveAt: dateTimeSchema.nullable().optional(),
  commentsCloseAt: dateTimeSchema.nullable().optional(),
  settings: settingsSchema.optional(),
  pillarIds: z
    .array(pillarIdSchema)
    .min(1)
    .max(PILLAR_IDS.length)
    .transform((values) => [...new Set(values)])
    .optional(),
  triageStatus: triageStatusSchema.optional(),
  relevanceConfidence: confidenceSchema,
  stance: stanceSchema.optional(),
  issueTagIds: issueTagIdsSchema.optional(),
});

export type InstrumentCreateInput = z.infer<typeof instrumentCreateSchema>;

export const instrumentNoteCreateSchema = z.strictObject({
  instrumentId: idSchema,
  body: z
    .string()
    .trim()
    .min(1, "Note cannot be empty")
    .max(
      INSTRUMENT_NOTE_MAX_LENGTH,
      `Note cannot exceed ${INSTRUMENT_NOTE_MAX_LENGTH} characters`
    ),
});

export type InstrumentNoteCreateInput = z.infer<typeof instrumentNoteCreateSchema>;

export const userRoleUpdateSchema = z.strictObject({
  role: z.enum(ALL_ROLES),
});

export type UserRoleUpdateInput = z.infer<typeof userRoleUpdateSchema>;

/** Flatten zod issues into a serializable shape for the 400 response. */
export function formatIssues(
  error: z.ZodError
): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
}
