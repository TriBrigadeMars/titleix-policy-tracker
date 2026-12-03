"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

/** One row of the primary accessible view. Cells are pre-formatted text. */
export interface GeoTableRow {
  code: string;
  geoId: string;
  name: string;
  /** Sort key for the value column; null sorts last (no data / suppressed). */
  sortValue: number | null;
  /** Displayed value: number, "0", "No data", or a suppression label. */
  valueText: string;
  /** Optional secondary columns, keyed by column id. */
  cells: Record<string, string>;
  /** `?sel=` link for this row (works without JS). */
  href: string;
}

export interface GeoTableColumn {
  id: string;
  label: string;
}

type SortKey = "name" | "value";
type SortDir = "ascending" | "descending";

export interface GeoDataTableProps {
  id: string;
  caption: string;
  valueLabel: string;
  rows: GeoTableRow[];
  extraColumns?: GeoTableColumn[];
  selectedCode: string | null;
  onSelect: (code: string) => void;
  /** When true, scroll the selected row into view (set for map-originated selections). */
  scrollToSelection?: boolean;
}

/**
 * Deterministic codepoint name order. The initial table render (name,
 * ascending) happens during SSR *and* the first client render, so the
 * comparison must not depend on host locale/ICU data (`localeCompare` can
 * order punctuation differently across environments and cause a hydration
 * mismatch in row order).
 */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortRows(rows: readonly GeoTableRow[], key: SortKey, dir: SortDir): GeoTableRow[] {
  const sign = dir === "ascending" ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === "value") {
      // Missing values always sort last, whichever direction.
      if (a.sortValue === null && b.sortValue === null) return compareNames(a.name, b.name);
      if (a.sortValue === null) return 1;
      if (b.sortValue === null) return -1;
      if (a.sortValue !== b.sortValue) return (a.sortValue - b.sortValue) * sign;
      return compareNames(a.name, b.name);
    }
    return compareNames(a.name, b.name) * sign;
  });
}

export function filterRows(rows: readonly GeoTableRow[], query: string): GeoTableRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((r) => r.name.toLowerCase().includes(q) || r.code.toLowerCase() === q);
}

export function GeoDataTable({
  id,
  caption,
  valueLabel,
  rows,
  extraColumns = [],
  selectedCode,
  onSelect,
  scrollToSelection = false,
}: GeoDataTableProps) {
  const uid = useId();
  const listId = `${uid}-geographies`;
  const searchId = `${uid}-search`;
  const [sortKey, setSortKey] = useState<SortKey>("name");
  const [sortDir, setSortDir] = useState<SortDir>("ascending");
  const [query, setQuery] = useState("");
  const selectedRowRef = useRef<HTMLTableRowElement>(null);

  const visible = useMemo(
    () => sortRows(filterRows(rows, query), sortKey, sortDir),
    [rows, query, sortKey, sortDir]
  );

  useEffect(() => {
    if (!scrollToSelection || !selectedRowRef.current) return;
    selectedRowRef.current.scrollIntoView({ block: "nearest", behavior: "auto" });
  }, [selectedCode, scrollToSelection]);

  function toggleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === "ascending" ? "descending" : "ascending"));
    } else {
      setSortKey(key);
      setSortDir(key === "value" ? "descending" : "ascending");
    }
  }

  function onSearchChange(value: string) {
    setQuery(value);
    // Picking an option from the datalist commits the selection.
    const exact = rows.find(
      (r) => r.name.toLowerCase() === value.trim().toLowerCase() || r.code.toLowerCase() === value.trim().toLowerCase()
    );
    if (exact && value.trim().length > 2) onSelect(exact.code);
  }

  const sortButton = (key: SortKey, label: string) => (
    <button
      type="button"
      onClick={() => toggleSort(key)}
      className="inline-flex items-center gap-1 font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
    >
      {label}
      <span aria-hidden="true">{sortKey === key ? (sortDir === "ascending" ? "▲" : "▼") : "↕"}</span>
    </button>
  );

  return (
    <section id={id} tabIndex={-1} aria-labelledby={`${uid}-caption`} className="space-y-3 focus:outline-none">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor={searchId} className="text-sm font-medium">
            Find a state or territory
          </label>
          {/* `input[list]` exposes the combobox role natively. */}
          <input
            id={searchId}
            type="search"
            list={listId}
            value={query}
            autoComplete="off"
            onChange={(e) => onSearchChange(e.target.value)}
            className="h-9 w-64 max-w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-describedby={`${uid}-count`}
          />
          <datalist id={listId}>
            {rows.map((r) => (
              <option key={r.code} value={r.name}>
                {r.code}
              </option>
            ))}
          </datalist>
        </div>
        <p id={`${uid}-count`} className="text-sm text-muted-foreground">
          Showing {visible.length} of {rows.length}
        </p>
      </div>

      <div className="max-h-[32rem] overflow-auto rounded-md border">
        <table className="w-full caption-bottom text-sm">
          <caption id={`${uid}-caption`} className="sr-only">
            {caption}
          </caption>
          <thead className="sticky top-0 z-10 bg-card">
            <tr className="border-b">
              <th scope="col" aria-sort={sortKey === "name" ? sortDir : "none"} className="px-3 py-2 text-left">
                {sortButton("name", "Jurisdiction")}
              </th>
              <th scope="col" aria-sort={sortKey === "value" ? sortDir : "none"} className="px-3 py-2 text-left">
                {sortButton("value", valueLabel)}
              </th>
              {extraColumns.map((c) => (
                <th key={c.id} scope="col" className="px-3 py-2 text-left font-medium">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const selected = r.code === selectedCode;
              return (
                <tr
                  key={r.code}
                  ref={selected ? selectedRowRef : undefined}
                  data-code={r.code}
                  className={`border-b last:border-0 ${selected ? "bg-accent text-accent-foreground font-medium" : ""}`}
                >
                  <th scope="row" className="px-3 py-1.5 text-left font-normal">
                    <a
                      href={r.href}
                      aria-current={selected ? "true" : undefined}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                        e.preventDefault();
                        onSelect(r.code);
                      }}
                      className="underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                    >
                      {r.name} <span className="text-muted-foreground">({r.code})</span>
                    </a>
                  </th>
                  <td className="px-3 py-1.5 tabular-nums">{r.valueText}</td>
                  {extraColumns.map((c) => (
                    <td key={c.id} className="px-3 py-1.5 tabular-nums">
                      {r.cells[c.id] ?? ""}
                    </td>
                  ))}
                </tr>
              );
            })}
            {visible.length === 0 && (
              <tr>
                <td colSpan={2 + extraColumns.length} className="px-3 py-4 text-center text-muted-foreground">
                  No state or territory matches “{query}”.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
