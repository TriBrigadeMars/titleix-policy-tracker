"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { allowedVisibilities, VISIBILITY_LABELS } from "@/components/document-capture-dialog";
import {
  shortSha,
  type DocVisibilityValue,
  type LibraryCollectionSummary,
  type LibraryRole,
} from "@/components/library-shell";

export const EXPORT_FORMATS = [
  { format: "zip", label: "ZIP packet" },
  { format: "bibtex", label: "BibTeX" },
  { format: "csl", label: "CSL-JSON" },
  { format: "bluebook", label: "Bluebook" },
] as const;

export function collectionExportHref(collectionId: string, format: string): string {
  return `/api/collections/${encodeURIComponent(collectionId)}/export?format=${encodeURIComponent(format)}`;
}

interface CollectionsPanelProps {
  collections: LibraryCollectionSummary[];
  role: LibraryRole;
}

export function CollectionsPanel({ collections, role }: CollectionsPanelProps) {
  const router = useRouter();
  const visibilities = allowedVisibilities(role);
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<DocVisibilityValue>("PRIVATE");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    if (!visibilities.includes(visibility)) {
      setStatus("Your role cannot use that visibility.");
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch("/api/collections", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ name: trimmed, visibility }),
      });
      if (!res.ok) throw new Error(`Could not create collection (HTTP ${res.status})`);
      setName("");
      setStatus(`Created “${trimmed}”.`);
      router.refresh();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not create collection");
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(collection: LibraryCollectionSummary) {
    if (!window.confirm(`Delete the collection “${collection.name}”? Archived documents are kept.`)) {
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const res = await fetch(`/api/collections/${encodeURIComponent(collection.id)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(`Could not delete collection (HTTP ${res.status})`);
      setStatus(`Deleted “${collection.name}”.`);
      router.refresh();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Could not delete collection");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 rounded-md border p-4">
      <h2 className="text-lg font-semibold">Collections</h2>

      <form onSubmit={onCreate} className="space-y-2" aria-label="Create collection">
        <div className="space-y-1">
          <Label htmlFor="collection-name">New collection</Label>
          <Input
            id="collection-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Research packet name"
            maxLength={200}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="collection-visibility">Visibility</Label>
          <select
            id="collection-visibility"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as DocVisibilityValue)}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
          >
            {visibilities.map((v) => (
              <option key={v} value={v}>
                {VISIBILITY_LABELS[v]}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>
          Create collection
        </Button>
      </form>

      <p
        aria-live="polite"
        role={status && /could not|cannot/i.test(status) ? "alert" : undefined}
        className="text-sm text-muted-foreground"
      >
        {status}
      </p>

      {collections.length === 0 ? (
        <p className="text-sm text-muted-foreground">No collections yet.</p>
      ) : (
        <ul className="space-y-4">
          {collections.map((c) => (
            <li key={c.id} className="space-y-2 border-t pt-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium">{c.name}</p>
                  {c.description && <p className="text-xs text-muted-foreground">{c.description}</p>}
                </div>
                <Badge variant="outline">{c.visibility.toLowerCase()}</Badge>
              </div>

              {c.items.length === 0 ? (
                <p className="text-xs text-muted-foreground">No pinned versions.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {c.items.map((item) => (
                    <li key={item.id}>
                      <Link
                        href={`/library/${encodeURIComponent(item.documentId)}?v=${encodeURIComponent(item.versionId)}`}
                        className="hover:underline"
                      >
                        {item.documentTitle}
                      </Link>{" "}
                      <span className="text-xs text-muted-foreground" title={`SHA-256 ${item.sha256}`}>
                        v{item.versionNumber} · {shortSha(item.sha256)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-1.5" aria-label={`Export ${c.name}`}>
                {EXPORT_FORMATS.map(({ format, label }) => (
                  <a
                    key={format}
                    href={collectionExportHref(c.id, format)}
                    download
                    className="rounded-md border px-2 py-1 text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {label}
                  </a>
                ))}
              </div>

              {c.isOwner && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => onDelete(c)}
                >
                  Delete collection
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
