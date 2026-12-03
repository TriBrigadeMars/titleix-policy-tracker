import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  MAX_CHUNK_BYTES,
  MAX_EXTRACTED_CHARS,
  MAX_INPUT_BYTES,
  MAX_XML_DEPTH,
  extractDocumentText,
  htmlToText,
  normalizeText,
  splitIntoChunks,
  xmlToText,
} from "./extract";

/** Build a minimal valid PDF; each entry in `pages` is that page's text (or null for no content). */
function makePdf(pages: Array<string | null>): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  // 1: catalog, 2: pages, 3: font, then per page: page obj + content obj.
  let next = 4;
  const pageObjs: Array<[number, string]> = [];
  for (const text of pages) {
    const pageId = next++;
    pageIds.push(pageId);
    if (text === null) {
      pageObjs.push([
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>`,
      ]);
    } else {
      const contentId = next++;
      const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
      pageObjs.push([
        pageId,
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
      ]);
      pageObjs.push([
        contentId,
        `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
      ]);
    }
  }
  objects[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  objects[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;
  for (const [id, body] of pageObjs) objects[id] = body;

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(pdf, "latin1");
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    pdf += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function makeDocx(paragraphs: string[]): Buffer {
  const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`)
    .join("");
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
      ),
      "_rels/.rels": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
      ),
      "word/document.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`
      ),
    })
  );
}

describe("extractDocumentText", () => {
  it("extracts HTML text and strips script/style content", async () => {
    const html = `<!doctype html><html><head><title>t</title><style>.x{color:red}</style></head>
      <body><h1>Title IX &amp; Athletics</h1><script>alert("pwned")</script>
      <p>Equal opportunity in sports.</p><noscript>enable js</noscript></body></html>`;
    const r = await extractDocumentText(Buffer.from(html), "text/html; charset=utf-8");
    expect(r.status).toBe("EXTRACTED");
    const text = r.chunks.map((c) => c.content).join("\n");
    expect(text).toContain("Title IX & Athletics");
    expect(text).toContain("Equal opportunity in sports.");
    expect(text).not.toContain("alert");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("enable js");
    expect(r.pageCount).toBeNull();
    expect(r.chunks[0].pageNumber).toBeNull();
  });

  it("extracts Congress USLM XML in document order", async () => {
    const xml = `<?xml version="1.0"?>
      <bill xmlns="http://schemas.gpo.gov/xml/uslm">
        <main><section identifier="/us/bill/118/hr/1/s1">
          <num>§ 1.</num><heading>Short title</heading>
          <content><p>This Act may be cited as the &quot;Fairness Act&quot;.</p></content>
        </section>
        <section><num>§ 2.</num><heading>Athletics</heading>
          <content>No person shall be excluded.</content></section></main>
      </bill>`;
    const r = await extractDocumentText(Buffer.from(xml), "application/xml");
    expect(r.status).toBe("EXTRACTED");
    const text = r.chunks.map((c) => c.content).join("\n");
    expect(text).toContain("Short title");
    expect(text).toContain('"Fairness Act"');
    expect(text.indexOf("§ 1.")).toBeLessThan(text.indexOf("§ 2."));
    expect(text).toMatch(/§ 1\.\s*\n\s*Short title/);
    expect(r.wordCount).toBeGreaterThan(10);
  });

  it("handles plain text and markdown, removing NUL bytes", async () => {
    const r = await extractDocumentText(
      Buffer.from("﻿# Heading\u0000\n\nBody   text\twith  spaces"),
      "text/markdown"
    );
    expect(r.status).toBe("EXTRACTED");
    expect(r.chunks).toEqual([{ chunkIndex: 0, pageNumber: null, content: "# Heading\n\nBody text with spaces" }]);
    expect(r.wordCount).toBe(6);
  });

  it("extracts a PDF with per-page chunks", async () => {
    const pdf = makePdf(["Title IX athletics page one", "Second page about housing"]);
    const r = await extractDocumentText(pdf, "application/pdf");
    expect(r.status).toBe("EXTRACTED");
    expect(r.pageCount).toBe(2);
    expect(r.chunks).toHaveLength(2);
    expect(r.chunks[0]).toMatchObject({ chunkIndex: 0, pageNumber: 1 });
    expect(r.chunks[0].content).toContain("Title IX athletics page one");
    expect(r.chunks[1]).toMatchObject({ chunkIndex: 1, pageNumber: 2 });
    expect(r.chunks[1].content).toContain("Second page about housing");
    expect(r.wordCount).toBe(9);
  }, 30_000);

  it("sniffs PDFs served as octet-stream", async () => {
    const r = await extractDocumentText(makePdf(["sniffed"]), "application/octet-stream");
    expect(r.status).toBe("EXTRACTED");
    expect(r.chunks[0].content).toBe("sniffed");
  }, 30_000);

  it("marks scanned (image-only) PDFs as NO_TEXT_LAYER", async () => {
    const r = await extractDocumentText(makePdf([null, null]), "application/pdf");
    expect(r).toEqual({ status: "NO_TEXT_LAYER", pageCount: 2, wordCount: 0, chunks: [] });
  }, 30_000);

  it("extracts DOCX via mammoth", async () => {
    const r = await extractDocumentText(
      makeDocx(["Policy memo", "Grievance procedures apply."]),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(r.status).toBe("EXTRACTED");
    const text = r.chunks.map((c) => c.content).join("\n");
    expect(text).toContain("Policy memo");
    expect(text).toContain("Grievance procedures apply.");
  });

  it("returns FAILED for corrupt input and unsupported types", async () => {
    expect((await extractDocumentText(Buffer.from("%PDF-1.4 garbage"), "application/pdf")).status).toBe("FAILED");
    expect((await extractDocumentText(Buffer.from("not a zip"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).status).toBe("FAILED");
    expect((await extractDocumentText(Buffer.from([1, 2, 3]), "image/png")).status).toBe("FAILED");
  }, 30_000);

  it("splits long text into ≤8 KB chunks with sequential indexes", async () => {
    const para = "Title IX requires equitable treatment of athletes. ".repeat(40);
    const text = Array.from({ length: 20 }, () => para).join("\n\n");
    const r = await extractDocumentText(Buffer.from(text), "text/plain");
    expect(r.chunks.length).toBeGreaterThan(1);
    r.chunks.forEach((c, i) => {
      expect(c.chunkIndex).toBe(i);
      expect(Buffer.byteLength(c.content, "utf8")).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
    });
    const words = r.chunks.reduce((n, c) => n + c.content.split(/\s+/).length, 0);
    expect(words).toBe(r.wordCount);
  });
});

describe("splitIntoChunks", () => {
  it("respects the byte budget for multibyte text without splitting surrogate pairs", () => {
    const text = "😀".repeat(5000) + " " + "é".repeat(5000);
    const chunks = splitIntoChunks(text, 1000);
    for (const c of chunks) {
      expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(1000);
      expect(c).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(chunks.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  });

  it("never splits a surrogate pair even when the budget is smaller than one emoji", () => {
    const chunks = splitIntoChunks("😀x", 3);
    for (const c of chunks) {
      expect(c).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(chunks.join("")).toBe("😀x");
  });

  it("normalizeText strips control characters", () => {
    expect(normalizeText("a\u0000b\u0007c\r\nd")).toBe("a b c\nd");
  });
});

describe("extraction resource bounds and XXE", () => {
  it("does not expand external or recursive XML entities", async () => {
    const xml = `<?xml version="1.0"?>
      <!DOCTYPE bomb [
        <!ENTITY xxe SYSTEM "file:///etc/passwd">
        <!ENTITY lol "lol">
        <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
        <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
      ]>
      <doc>&xxe;&lol3;safe</doc>`;
    const r = await extractDocumentText(Buffer.from(xml), "application/xml");
    const text = r.chunks.map((c) => c.content).join("");
    expect(text).not.toMatch(/root:/);
    expect(text.length).toBeLessThan(500);
    expect((text.match(/lol/g) ?? []).length).toBeLessThan(20);
    if (r.status === "EXTRACTED") expect(text).toContain("safe");
    else expect(r.status).toBe("FAILED");
  });

  it("stops walking XML past MAX_XML_DEPTH without throwing", () => {
    const depth = MAX_XML_DEPTH + 20;
    const xml = `${"<n>".repeat(depth)}leaf${"</n>".repeat(depth)}`;
    expect(() => xmlToText(xml)).not.toThrow();
    expect(xmlToText(xml).length).toBeLessThan(xml.length);
  });

  it("rejects oversized inputs and caps HTML extraction length", async () => {
    const huge = await extractDocumentText(Buffer.alloc(MAX_INPUT_BYTES + 1), "text/plain");
    expect(huge.status).toBe("FAILED");
    const html = htmlToText(`<p>${"a".repeat(MAX_EXTRACTED_CHARS + 500)}</p>`);
    expect(html.length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);
  });

  it("does not split a surrogate pair at the HTML extraction cap", () => {
    // The leading "x" offsets the cap boundary into the middle of a pair
    // (emoji start at odd indices; the cap boundary lands on an even one).
    const html = `<span>x${"😀".repeat(MAX_EXTRACTED_CHARS)}</span>`;
    const text = htmlToText(html);
    expect(text.length).toBeLessThanOrEqual(MAX_EXTRACTED_CHARS);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect([...text].slice(0, 2).join("")).toBe("x😀");
  });
});
