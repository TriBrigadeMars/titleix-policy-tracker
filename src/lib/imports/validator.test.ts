// All fixture values are SYNTHETIC test data.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapLocalPGlite, type LocalDatabaseHandle } from "@/lib/local-runtime/pglite-bootstrap";
import { parseDelimitedText } from "./parsers";
import type { ColumnMapping } from "./validator";
import {
  CommitImportError,
  buildErrorsCsv,
  commitCustomImport,
  parseCalendarDate,
  previewCustomRows,
  safeCsvCell,
} from "./validator";

const mapping: ColumnMapping = {
  geoColumn: "county_fips",
  geoKind: "COUNTY",
  fields: [
    { name: "county_fips", label: "County FIPS", dataType: "string" },
    { name: "rate", label: "Rate", dataType: "number", isMetric: true, unit: "per 1,000" },
    { name: "reported", label: "Reported", dataType: "boolean" },
    { name: "as_of", label: "As of", dataType: "date" },
  ],
};

const goodRow = (fips: string) => ({
  county_fips: fips,
  rate: "1.5",
  reported: "yes",
  as_of: "2026-01-31",
});

describe("parseCalendarDate", () => {
  it("accepts real calendar dates and normalises them", () => {
    expect(parseCalendarDate("2026-01-31")).toBe("2026-01-31");
    expect(parseCalendarDate(" 2026-1-5 ")).toBe("2026-01-05");
    expect(parseCalendarDate("1/31/2026")).toBe("2026-01-31");
    expect(parseCalendarDate("2024-02-29")).toBe("2024-02-29");
    expect(parseCalendarDate("2026-01-31T12:00:00Z")).toBe("2026-01-31");
  });

  it("rejects impossible dates instead of rolling them forward", () => {
    expect(parseCalendarDate("2026-02-30")).toBeNull();
    expect(parseCalendarDate("2026-02-31")).toBeNull();
    expect(parseCalendarDate("2026-04-31")).toBeNull();
    expect(parseCalendarDate("2025-02-29")).toBeNull();
    expect(parseCalendarDate("2026-13-01")).toBeNull();
    expect(parseCalendarDate("31/01/2026")).toBeNull();
    expect(parseCalendarDate("not a date")).toBeNull();
    expect(parseCalendarDate("")).toBeNull();
  });
});

describe("previewCustomRows", () => {
  it("coerces mapped fields and reports a clean preview", () => {
    const result = previewCustomRows([goodRow("06037"), goodRow("01001")], mapping);
    expect(result).toMatchObject({
      totalRows: 2,
      validCount: 2,
      rejectedCount: 0,
      insertCount: 2,
      replaceCount: 0,
      errorsCsv: null,
    });
    expect(result.sampleRows[0]).toEqual({
      county_fips: "06037",
      rate: 1.5,
      reported: true,
      as_of: "2026-01-31",
    });
  });

  it("counts a row whose key is already present as a replacement", () => {
    const result = previewCustomRows(
      [goodRow("06037"), goodRow("01001")],
      mapping,
      new Set(["COUNTY:06037"])
    );
    expect(result.insertCount).toBe(1);
    expect(result.replaceCount).toBe(1);
  });

  it("accepts a plain key list as well as a set", () => {
    const result = previewCustomRows([goodRow("06037")], mapping, ["COUNTY:06037"]);
    expect(result.replaceCount).toBe(1);
  });

  it("rejects bad numbers, booleans, dates, NUL bytes and geo keys", () => {
    const result = previewCustomRows(
      [
        { county_fips: "06037", rate: "12abc", reported: "maybe", as_of: "2026-02-30" },
        { county_fips: "06037", rate: "1e999", reported: "yes", as_of: "2026-01-31" },
        { county_fips: "99999", rate: "1", reported: "yes", as_of: "2026-01-31" },
        { county_fips: "06037", rate: "1", reported: "yes", as_of: "2026-01-31\u0000" },
        goodRow("01001"),
      ],
      mapping
    );

    expect(result.validCount).toBe(1);
    expect(result.rejectedCount).toBe(4);
    expect(result.errorsCsv).toContain("row_number,column,reason,raw_value");
    expect(result.errorsCsv).toContain("Not a number");
    expect(result.errorsCsv).toContain("Not a boolean");
    expect(result.errorsCsv).toContain("Not a real calendar date");
    expect(result.errorsCsv).toContain("Number is out of range");
    expect(result.errorsCsv).toContain("Not a valid COUNTY key");
    expect(result.errorsCsv).toContain("Contains a NUL byte");
  });

  it("parses boolean words true/false/1/0 case-insensitively", () => {
    const result = previewCustomRows(
      ["true", "FALSE", "1", "0"].map((reported, i) => ({
        county_fips: "06037",
        rate: String(i),
        reported,
        as_of: "2026-01-31",
      })),
      mapping
    );
    expect(result.rejectedCount).toBe(0);
    expect(result.sampleRows.map((row) => row.reported)).toEqual([true, false, true, false]);
  });

  it("rejects NaN, Infinity and out-of-range exponents as numbers", () => {
    const result = previewCustomRows(
      [
        { ...goodRow("06037"), rate: "NaN" },
        { ...goodRow("06037"), rate: "Infinity" },
        { ...goodRow("06037"), rate: "-1e309" },
      ],
      mapping
    );
    expect(result.rejectedCount).toBe(3);
    expect(result.errorsCsv).toContain("Not a number");
    expect(result.errorsCsv).toContain("Number is out of range");
  });

  it("treats an empty cell as a missing value, not an error", () => {
    const result = previewCustomRows(
      [{ county_fips: "06037", rate: "", reported: "", as_of: "" }],
      mapping
    );
    expect(result.rejectedCount).toBe(0);
    expect(result.sampleRows[0]).toEqual({
      county_fips: "06037",
      rate: null,
      reported: null,
      as_of: null,
    });
  });

  it("keeps leading zeros in keys and string fields", () => {
    const result = previewCustomRows([goodRow("01001")], mapping);
    expect(result.sampleRows[0].county_fips).toBe("01001");
  });

  it("rejects a mapping that names columns the table does not have", () => {
    expect(() => previewCustomRows([goodRow("06037")], { ...mapping, geoColumn: "nope" })).toThrow(
      /not a column/
    );
    expect(() =>
      previewCustomRows([goodRow("06037")], {
        ...mapping,
        fields: [...mapping.fields, { name: "missing", label: "Missing", dataType: "string" }],
      })
    ).toThrow(/not a column/);
  });

  it("rejects a structurally invalid mapping", () => {
    expect(() => previewCustomRows([goodRow("06037")], { ...mapping, geoKind: "COUNTY", geoColumn: null })).toThrow(
      /requires a geoColumn/
    );
    expect(() => previewCustomRows([goodRow("06037")], { ...mapping, fields: [] })).toThrow(
      /At least one field/
    );
    expect(() =>
      previewCustomRows([goodRow("06037")], {
        ...mapping,
        fields: [mapping.fields[0], mapping.fields[0]],
      })
    ).toThrow(/Duplicate field mapping/);
  });

  it("works without a geo key, counting every row as an insert", () => {
    const result = previewCustomRows(
      [{ rate: "2" }],
      { geoColumn: null, geoKind: "NONE", fields: [{ name: "rate", label: "Rate", dataType: "number" }] },
      new Set(["COUNTY:06037"])
    );
    expect(result).toMatchObject({ insertCount: 1, replaceCount: 0, rejectedCount: 0 });
  });
});

describe("errors.csv escaping", () => {
  it("neutralises spreadsheet formula injection", () => {
    expect(safeCsvCell("=1+1")).toBe("'=1+1");
    expect(safeCsvCell("+SUM(A1)")).toBe("'+SUM(A1)");
    expect(safeCsvCell("-5")).toBe("'-5");
    expect(safeCsvCell("@cmd")).toBe("'@cmd");
    expect(safeCsvCell("\t=cmd")).toBe("'\t=cmd");
    expect(safeCsvCell("\r=cmd")).toBe("\"'\r=cmd\"");
    expect(safeCsvCell("|cmd")).toBe("'|cmd");
    expect(safeCsvCell("  |HYPERLINK")).toBe("'  |HYPERLINK");
    expect(safeCsvCell("   =cmd")).toBe("'   =cmd");
    expect(safeCsvCell("plain")).toBe("plain");
  });

  it("quotes cells containing separators and quotes", () => {
    expect(safeCsvCell("a,b")).toBe('"a,b"');
    expect(safeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(safeCsvCell("line\nbreak")).toBe('"line\nbreak"');
  });

  it("emits one line per failing cell with the raw value intact", () => {
    const csv = buildErrorsCsv([
      { rowNumber: 2, column: "rate", reason: "Not a number", rawValue: "=1+1" },
    ]);
    expect(csv).toBe("row_number,column,reason,raw_value\n2,rate,Not a number,'=1+1\n");
  });
});

describe("commitCustomImport (in-memory PGlite)", () => {
  let handle: LocalDatabaseHandle;
  let db: PrismaClient;
  let datasetId: string;
  let otherDatasetId: string;
  const userId = "user-imports";

  beforeAll(async () => {
    handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    db = handle.prisma;
    await db.user.create({
      data: { id: userId, email: "imports@example.test", name: "Import Tester", role: "ADMIN" },
    });
    const dataset = await db.customDataset.create({
      data: { slug: "county-rates", name: "County rates", sourceKind: "FILE", ownerId: userId },
    });
    datasetId = dataset.id;
    const other = await db.customDataset.create({
      data: { slug: "other-rates", name: "Other rates", sourceKind: "FILE", ownerId: userId },
    });
    otherDatasetId = other.id;
  }, 120_000);

  afterAll(async () => {
    await handle?.close();
  }, 60_000);

  async function newImport(targetDatasetId: string) {
    return db.customDatasetImport.create({
      data: { datasetId: targetDatasetId, status: "PREVIEWED", rowCount: 0 },
    });
  }

  it("writes fields and rows, then swaps activeImportId in one transaction", async () => {
    const record = await newImport(datasetId);
    const result = await commitCustomImport({
      importId: record.id,
      datasetId,
      rows: [goodRow("06037"), goodRow("01001"), { ...goodRow("48201"), rate: "oops" }],
      mapping,
      db,
    });

    expect(result).toEqual({ insertedCount: 2, rejectedCount: 1 });

    const dataset = await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } });
    expect(dataset.activeImportId).toBe(record.id);
    expect(dataset.geoKind).toBe("COUNTY");

    const stored = await db.customDatasetImport.findUniqueOrThrow({ where: { id: record.id } });
    expect(stored.status).toBe("COMMITTED");
    expect(stored.insertedCount).toBe(2);
    expect(stored.rejectedCount).toBe(1);
    expect(stored.rowCount).toBe(3);
    expect(stored.committedAt).not.toBeNull();
    expect(stored.columnMapping).toMatchObject({ geoKind: "COUNTY", geoColumn: "county_fips" });

    const rows = await db.customDatasetRow.findMany({
      where: { importId: record.id },
      orderBy: { rowIndex: "asc" },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ datasetId, geoKind: "COUNTY", geoKey: "COUNTY:06037", rowIndex: 1 });
    expect(rows[0].values).toEqual({
      county_fips: "06037",
      rate: 1.5,
      reported: true,
      as_of: "2026-01-31",
    });

    const fields = await db.customDatasetField.findMany({
      where: { datasetId },
      orderBy: { sortOrder: "asc" },
    });
    expect(fields.map((f) => f.name)).toEqual(["county_fips", "rate", "reported", "as_of"]);
    expect(fields[0]).toMatchObject({ isGeoKey: true, dataType: "string", sortOrder: 0 });
    expect(fields[1]).toMatchObject({ isMetric: true, unit: "per 1,000", dataType: "number" });
  });

  it("commits null-prototype rows straight from parseDelimitedText", async () => {
    const table = parseDelimitedText(
      [
        "county_fips,rate,reported,as_of",
        "06037,1.5,yes,2026-01-31",
        "01001,2.25,no,2026-02-01",
        "99999,1,yes,2026-01-31", // invalid county key on purpose
      ].join("\n")
    );
    // Parser records are Object.create(null): they must validate, serialize
    // and write through Prisma's Json path without a hitch.
    expect(Object.getPrototypeOf(table.rows[0])).toBeNull();
    const preview = previewCustomRows(table.rows, mapping);
    expect(preview).toMatchObject({ totalRows: 3, validCount: 2, rejectedCount: 1 });

    const record = await newImport(datasetId);
    const result = await commitCustomImport({
      importId: record.id,
      datasetId,
      rows: table.rows,
      mapping,
      db,
    });
    expect(result).toEqual({ insertedCount: 2, rejectedCount: 1 });

    const stored = await db.customDatasetRow.findFirstOrThrow({
      where: { importId: record.id, geoKey: "COUNTY:06037" },
    });
    expect(stored.values).toEqual({
      county_fips: "06037",
      rate: 1.5,
      reported: true,
      as_of: "2026-01-31",
    });
  });

  it("swaps the pointer to a later import and keeps the earlier rows intact", async () => {
    const firstImportId = (await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } })).activeImportId;
    const rowsBefore = await db.customDatasetRow.count({ where: { datasetId } });
    const record = await newImport(datasetId);
    const result = await commitCustomImport({
      importId: record.id,
      datasetId,
      rows: [goodRow("06059")],
      mapping,
      db,
    });
    expect(result.insertedCount).toBe(1);

    const dataset = await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } });
    expect(dataset.activeImportId).toBe(record.id);
    // Rows are per-import history; readers follow activeImportId.
    expect(await db.customDatasetRow.count({ where: { datasetId } })).toBe(rowsBefore + 1);
    expect(await db.customDatasetRow.count({ where: { importId: firstImportId! } })).toBe(2);
  });

  it("does not duplicate fields when the same import is re-committed", async () => {
    const record = await newImport(datasetId);
    await commitCustomImport({ importId: record.id, datasetId, rows: [goodRow("06037")], mapping, db });
    await commitCustomImport({ importId: record.id, datasetId, rows: [goodRow("06037")], mapping, db });

    expect(await db.customDatasetField.count({ where: { datasetId } })).toBe(4);
    expect(await db.customDatasetRow.count({ where: { importId: record.id } })).toBe(1);
  });

  it("marks an all-rejected import FAILED and leaves the active import alone", async () => {
    const before = (await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } })).activeImportId;
    const record = await newImport(datasetId);
    const result = await commitCustomImport({
      importId: record.id,
      datasetId,
      rows: [{ county_fips: "not-a-fips", rate: "x", reported: "maybe", as_of: "nope" }],
      mapping,
      db,
    });

    expect(result).toEqual({ insertedCount: 0, rejectedCount: 1 });
    const stored = await db.customDatasetImport.findUniqueOrThrow({ where: { id: record.id } });
    expect(stored.status).toBe("FAILED");
    expect((await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } })).activeImportId).toBe(before);
    expect(await db.customDatasetRow.count({ where: { importId: record.id } })).toBe(0);
  });

  it("rolls the whole commit back when the import does not belong to the dataset", async () => {
    const foreignImport = await newImport(otherDatasetId);
    const before = await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } });

    await expect(
      commitCustomImport({
        importId: foreignImport.id,
        datasetId,
        rows: [goodRow("06037"), goodRow("01001")],
        mapping,
        db,
      })
    ).rejects.toBeInstanceOf(CommitImportError);

    // Rows and fields were written inside the transaction before the updateMany
    // rejected the pairing, and must all have been rolled back.
    const after = await db.customDataset.findUniqueOrThrow({ where: { id: datasetId } });
    expect(after.activeImportId).toBe(before.activeImportId);
    expect(after.geoKind).toBe(before.geoKind);
    expect(await db.customDatasetRow.count({ where: { importId: foreignImport.id } })).toBe(0);
    expect(
      (await db.customDatasetImport.findUniqueOrThrow({ where: { id: foreignImport.id } })).status
    ).toBe("PREVIEWED");
  });
});
