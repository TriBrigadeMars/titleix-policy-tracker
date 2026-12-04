"use client";

import { useState, type FormEvent } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DOCUMENT_KINDS,
  KIND_LABELS,
  type DocVisibilityValue,
  type DocumentKindValue,
  type LibraryRole,
} from "@/components/library-shell";

/**
 * Visibilities a role may choose when creating a document or collection.
 * READERs can only keep things private; EDITOR+ may share. The API enforces
 * the same rule; this only shapes the form.
 */
export function allowedVisibilities(role: LibraryRole): DocVisibilityValue[] {
  return role === "READER" ? ["PRIVATE"] : ["PRIVATE", "INTERNAL", "PUBLIC"];
}

export const VISIBILITY_LABELS: Record<DocVisibilityValue, string> = {
  PRIVATE: "Private (only me)",
  INTERNAL: "Internal (editors and admins)",
  PUBLIC: "Public",
};

export const UPLOAD_ACCEPT =
  ".pdf,.docx,.html,.htm,.xml,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/html,application/xml,text/xml,text/plain";

/**
 * Client-side mirror of the server's 25 MB cap (`MAX_DOCUMENT_BYTES` in
 * `src/lib/vault/fetchers/types.ts`, enforced with HTTP 413). Checking here
 * avoids uploading a file the server will certainly reject.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Returns a human-readable rejection message, or null when the size is fine. */
export function uploadSizeError(file: File | null): string | null {
  if (file && file.size > MAX_UPLOAD_BYTES) {
    const mb = file.size / (1024 * 1024);
    return `"${file.name}" is ${mb.toFixed(1)} MB; the upload limit is 25 MB.`;
  }
  return null;
}

type Mode = "url" | "upload";

async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
  } catch {
    // fall through
  }
  return `Request failed (HTTP ${res.status})`;
}

interface DocumentCaptureDialogProps {
  role: LibraryRole;
  onCaptured?: () => void;
}

export function DocumentCaptureDialog({ role, onCaptured }: DocumentCaptureDialogProps) {
  const visibilities = allowedVisibilities(role);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("url");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<DocumentKindValue>("OTHER");
  const [visibility, setVisibility] = useState<DocVisibilityValue>("PRIVATE");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reset() {
    setUrl("");
    setFile(null);
    setTitle("");
    setKind("OTHER");
    setVisibility("PRIVATE");
    setError(null);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!visibilities.includes(visibility)) {
      setError("Your role cannot use that visibility.");
      return;
    }
    let init: RequestInit;
    if (mode === "url") {
      if (!/^https:\/\//i.test(url.trim())) {
        setError("Enter an https:// URL.");
        return;
      }
      init = {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          mode: "url",
          url: url.trim(),
          kind,
          visibility,
          ...(title.trim() ? { title: title.trim() } : {}),
        }),
      };
    } else {
      if (!file) {
        setError("Choose a file to upload.");
        return;
      }
      const sizeError = uploadSizeError(file);
      if (sizeError) {
        setError(sizeError);
        return;
      }
      const form = new FormData();
      form.set("mode", "upload");
      form.set("file", file);
      form.set("kind", kind);
      form.set("visibility", visibility);
      if (title.trim()) form.set("title", title.trim());
      init = { method: "POST", headers: { Accept: "application/json" }, body: form };
    }

    setBusy(true);
    try {
      const res = await fetch("/api/documents", { ...init, credentials: "same-origin" });
      if (!res.ok) throw new Error(await errorMessage(res));
      reset();
      setOpen(false);
      onCaptured?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Capture failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button>Add document</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a document</DialogTitle>
          <DialogDescription>
            Capture a public https:// page or upload a PDF, DOCX, HTML, XML or TXT file. The
            original bytes are archived with a SHA-256 hash and retrieval details.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={onSubmit} className="space-y-4">
          <fieldset className="flex gap-4">
            <legend className="sr-only">Capture method</legend>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="capture-mode"
                value="url"
                checked={mode === "url"}
                onChange={() => setMode("url")}
              />
              Capture by URL
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="capture-mode"
                value="upload"
                checked={mode === "upload"}
                onChange={() => setMode("upload")}
              />
              Upload file
            </label>
          </fieldset>

          {mode === "url" ? (
            <div className="space-y-1">
              <Label htmlFor="capture-url">URL</Label>
              <Input
                id="capture-url"
                type="url"
                inputMode="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://"
              />
            </div>
          ) : (
            <div className="space-y-1">
              <Label htmlFor="capture-file">File</Label>
              <Input
                id="capture-file"
                type="file"
                required
                accept={UPLOAD_ACCEPT}
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="capture-title">Title (optional)</Label>
            <Input id="capture-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="capture-kind">Kind</Label>
              <select
                id="capture-kind"
                value={kind}
                onChange={(e) => setKind(e.target.value as DocumentKindValue)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                {DOCUMENT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="capture-visibility">Visibility</Label>
              <select
                id="capture-visibility"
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
          </div>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="submit" disabled={busy}>
              {busy ? "Saving…" : mode === "url" ? "Capture" : "Upload"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
