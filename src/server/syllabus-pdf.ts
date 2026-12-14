/**
 * Syllabus file text extraction (Cognitive Harness 2.0, Wave 6A).
 *
 * Decodes plain-text / Markdown syllabi directly as UTF-8 and extracts per-page
 * text from PDF syllabi via `pdfjs-dist/legacy/build/pdf.mjs` (capped at 80 pages).
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_SYLLABUS_PDF_PAGES = 80;

export class SyllabusPdfError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "invalid_syllabus_file") {
    super(message);
    this.name = "SyllabusPdfError";
    this.status = status;
    this.code = code;
  }
}

function standardFontsDir(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return (
    path.join(
      /* turbopackIgnore: true */ dir,
      "..",
      "..",
      "node_modules",
      "pdfjs-dist",
      "standard_fonts",
    ) + "/"
  );
}

/**
 * Extracts syllabus text from an uploaded file buffer.
 * - Non-`.pdf` files are decoded directly as UTF-8.
 * - `.pdf` files are parsed with `pdfjs-dist/legacy/build/pdf.mjs` up to 80 pages.
 */
export async function extractTextFromSyllabusBuffer(
  buffer: Uint8Array,
  filename: string,
): Promise<string> {
  const normalizedName = filename.trim().toLowerCase();
  if (!normalizedName.endsWith(".pdf")) {
    return new TextDecoder("utf-8").decode(buffer);
  }

  if (buffer.byteLength === 0) {
    throw new SyllabusPdfError(
      "Uploaded PDF syllabus is empty.",
      400,
      "empty_pdf",
    );
  }

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;

  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      standardFontDataUrl: standardFontsDir(),
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    const pageLimit = Math.min(doc.numPages, MAX_SYLLABUS_PDF_PAGES);
    if (pageLimit <= 0) {
      throw new SyllabusPdfError(
        "PDF syllabus contains no pages.",
        400,
        "empty_pdf",
      );
    }

    const pageTexts: string[] = [];
    for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      let pageText = "";
      for (const rawItem of content.items) {
        if (!rawItem || typeof rawItem !== "object" || !("str" in rawItem))
          continue;
        const item = rawItem as { str?: unknown; hasEOL?: unknown };
        if (typeof item.str !== "string") continue;
        pageText += item.str;
        pageText += item.hasEOL ? "\n" : " ";
      }
      const cleanedPage = pageText
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join("\n");
      if (cleanedPage) {
        pageTexts.push(cleanedPage);
      }
    }

    const joined = pageTexts.join("\n").trim();
    if (!joined) {
      throw new SyllabusPdfError(
        "No extractable text found in PDF syllabus (it may be scanned or image-only).",
        400,
        "empty_pdf_text",
      );
    }
    return joined;
  } catch (err) {
    if (err instanceof SyllabusPdfError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new SyllabusPdfError(
      `Failed to parse PDF syllabus "${filename}": ${detail}`,
      400,
      "corrupt_pdf",
    );
  } finally {
    try {
      await loadingTask?.destroy();
    } catch {
      // Best-effort cleanup of pdfjs loading task.
    }
  }
}

export interface PdfPageText {
  page: number;
  text: string;
  start: number;
  end: number;
}

export interface PdfTextResult {
  totalPages: number;
  pages: PdfPageText[];
  /** Normalized LF text; page ranges index this same string. */
  text: string;
}

/**
 * Extract per-page text from a PDF without the syllabus 80-page truncation.
 * The caller decides how much of the result to use. Scanned pages with no
 * text layer simply carry an empty string; the UI can then offer MinerU or
 * the original rather than pretending the page is empty.
 */
export async function extractPdfPages(
  buffer: Uint8Array,
): Promise<PdfTextResult> {
  if (buffer.byteLength === 0) {
    throw new SyllabusPdfError("PDF is empty.", 400, "empty_pdf");
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;
  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      standardFontDataUrl: standardFontsDir(),
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    if (doc.numPages <= 0) {
      throw new SyllabusPdfError("PDF contains no pages.", 400, "empty_pdf");
    }
    const pages: PdfPageText[] = [];
    let text = "";
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      let pageText = "";
      for (const rawItem of content.items) {
        if (!rawItem || typeof rawItem !== "object" || !("str" in rawItem))
          continue;
        const item = rawItem as { str?: unknown; hasEOL?: unknown };
        if (typeof item.str !== "string") continue;
        pageText += item.str;
        pageText += item.hasEOL ? "\n" : " ";
      }
      const cleaned = pageText
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, " ").trim())
        .join("\n");
      if (text.length > 0) text += "\n";
      const start = text.length;
      text += cleaned;
      pages.push({ page: pageNum, text: cleaned, start, end: text.length });
    }
    return { totalPages: doc.numPages, pages, text };
  } catch (err) {
    if (err instanceof SyllabusPdfError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SyllabusPdfError(
      `Failed to parse PDF: ${detail}`,
      400,
      "corrupt_pdf",
    );
  } finally {
    try {
      await loadingTask?.destroy();
    } catch {
      // Best effort.
    }
  }
}
