-- Kept in its own migration: PostgreSQL (and PGlite, whose migration runner
-- wraps each file in BEGIN/COMMIT) cannot use a newly added enum value in the
-- transaction that adds it ("unsafe use of new value"). Later migrations may
-- reference these values freely.

-- AlterEnum
ALTER TYPE "instrument_type" ADD VALUE IF NOT EXISTS 'GUIDANCE';
ALTER TYPE "instrument_type" ADD VALUE IF NOT EXISTS 'EXECUTIVE_ORDER';
ALTER TYPE "instrument_type" ADD VALUE IF NOT EXISTS 'LITIGATION';
ALTER TYPE "instrument_type" ADD VALUE IF NOT EXISTS 'ORDINANCE';

-- AlterEnum
ALTER TYPE "jurisdiction_level" ADD VALUE IF NOT EXISTS 'COUNTY';
ALTER TYPE "jurisdiction_level" ADD VALUE IF NOT EXISTS 'MUNICIPAL';
ALTER TYPE "jurisdiction_level" ADD VALUE IF NOT EXISTS 'SCHOOL_DISTRICT';

-- CreateEnum
CREATE TYPE "policy_stance" AS ENUM ('PROTECTIVE', 'RESTRICTIVE', 'PROCEDURAL', 'UNCODED');

-- CreateEnum
CREATE TYPE "geo_scale" AS ENUM ('COUNTRY', 'STATE', 'COUNTY', 'PLACE', 'LEA', 'SCHOOL', 'CAMPUS', 'TRACT', 'ZCTA', 'HPSA');

-- CreateEnum
CREATE TYPE "measure_type" AS ENUM ('SURVEY_PREVALENCE', 'REPORTED_INCIDENT', 'ADMIN_COUNT', 'ENFORCEMENT_PROCESS', 'COMPOSITE_INDEX', 'MORTALITY', 'ACCESS_PROXY');

-- CreateEnum
CREATE TYPE "suppression_reason" AS ENUM ('NONE', 'SMALL_CELL', 'UNSTABLE', 'LOW_COVERAGE', 'NOT_REPORTED', 'PH', 'GQ', 'SUPPRESSED');
