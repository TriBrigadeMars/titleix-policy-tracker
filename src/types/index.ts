import type { UserRole } from "@/lib/roles";
import type {
  InstrumentStatusValue,
  InstrumentTypeValue,
} from "@/lib/view-state";

export interface Jurisdiction {
  id: string;
  code: string;
  name: string;
  level: "FEDERAL" | "STATE" | "COUNTY" | "MUNICIPAL" | "SCHOOL_DISTRICT";
}

export interface IssueTag {
  id: string;
  slug: string;
  label: string;
  sortOrder: number;
  description: string | null;
}

/**
 * "BILL" | "STATUTE" | "REGULATION" | "GUIDANCE" | "EXECUTIVE_ORDER" |
 * "LITIGATION" | "ORDINANCE" — derived from `INSTRUMENT_TYPES`.
 */
export type InstrumentType = InstrumentTypeValue;

/**
 * "PROPOSED" | "PASSED" | "EFFECTIVE" | "ENJOINED" | "FAILED" | "VETOED" |
 * "REPEALED" — derived from `STATUSES` in `src/lib/view-state.ts`.
 */
export type InstrumentStatus = InstrumentStatusValue;

export type TriageStatus = "UNREVIEWED" | "RELEVANT" | "NOT_RELEVANT";

export interface Instrument {
  id: string;
  jurisdictionId: string;
  type: InstrumentType;
  identifier: string;
  title: string;
  status: InstrumentStatus;
  /** Effective triage for the requested pillar (from `InstrumentPillar`). */
  triageStatus: TriageStatus;
  source?: string | null;
  sourceId?: string | null;
  introducedAt: string | null;
  passedAt: string | null;
  effectiveAt: string | null;
  sourceUrl: string | null;
  rawSummary: string | null;
  relevanceConfidence: number | null;
  jurisdiction: Jurisdiction;
  issueTags: { issueTag: IssueTag }[];
  notes?: InstrumentNote[];
}

export interface InstrumentNote {
  id: string;
  instrumentId: string;
  authorId: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
  author: { id: string; name: string | null } | null;
}

export interface CellNote {
  id: string;
  jurisdictionId: string;
  issueTagId: string;
  authorId?: string | null;
  body: string;
  createdAt: string;
  updatedAt: string;
  jurisdiction: Jurisdiction;
  issueTag: IssueTag;
  author: { id: string; name: string | null } | null;
}

export interface HeatmapSummary {
  jurisdictionId: string;
  jurisdiction: Jurisdiction;
  relevantCount: number;
  pendingCount: number;
  issueTagCount: number;
  cellNoteCount: number;
  totalIssueTags: number;
  /**
   * Relevant count with only the review-state clamp applied. Present only when
   * a non-default view filter produced `relevantCount`.
   */
  unfilteredCount?: number;
}

export interface UserSummary {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role: UserRole;
  createdAt: string;
  updatedAt: string;
}
