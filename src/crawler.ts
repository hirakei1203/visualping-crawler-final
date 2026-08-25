#!/usr/bin/env -S npx tsx
/**
 * Visualping interview crawler.
 *
 * Crawls every page and resource reachable from a target site (same origin
 * only), sending HTTP Basic Auth on every request, and reports every
 * VISUALPING{<16 hex chars>} password it finds — in HTML text, HTML
 * attributes/comments, CSS, JS, JSON, HTTP response headers, cookies, and
 * raw bytes of binary resources (images, fonts, etc).
 *
 * Usage:
 *   npx tsx src/crawler.ts --target http://TARGET_HOST/ \
 *     --username <user> --password <pass>
 *
 * All target/credential info is passed as CLI parameters — nothing is
 * hardcoded so the same tool can be pointed at any authorized target.
 */

import { Command } from "commander";
import * as cheerio from "cheerio";
import { writeFile } from "node:fs/promises";
import { createWorker, type Worker as TesseractWorker } from "tesseract.js";

interface CliOptions {
  target: string;
  username?: string;
  password?: string;
  maxPages: number;
  maxDepth: number;
  concurrency: number;
  timeoutMs: number;
  userAgent: string;
  output?: string;
  verbose: boolean;
  ocr: boolean;
}

interface QueueItem {
  url: string;
  depth: number;
  referrer: string | null;
}

interface Finding {
  password: string;
  sourceUrl: string;
  location: string; // e.g. "html-body", "http-header:X-Flag", "css", "js", "binary-bytes"
}

const PASSWORD_RE = /VISUALPING\{[0-9a-fA-F]{16}\}/g;
// The task's own worked example — explicitly not one of the eight real ones.
const EXAMPLE_PASSWORD = "VISUALPING{0000deadbeef0000}";
// Binary files (e.g. JPEG EXIF/COM comment fields) can hold the bare 16-hex
// payload without the "VISUALPING{...}" wrapper — reconstruct it when found.
const BARE_HEX16_RE = /(?<![0-9a-fA-F{])[0-9a-fA-F]{16}(?![0-9a-fA-F}])/g;
// Loose match for OCR output: the hex segment may contain look-alike glyphs
// (e.g. "l" for "1") that OCR misreads, so accept any 16 word-characters
// there and validate/normalize afterwards rather than requiring strict hex.
const OCR_LOOSE_RE = /VISUALPING\{([0-9a-zA-Z]{16})\}/g;
// Characters that look like a hex digit in a monospace font and that OCR
// commonly confuses for one — only applied to characters that aren't
// already a valid hex digit.
const OCR_LOOKALIKES: Record<string, string> = {
  l: "1",
  I: "1",
  "|": "1",
  O: "0",
  o: "0",
  S: "5",
  s: "5",
  B: "8",
  Z: "2",
  q: "9",
  G: "6",
};

function normalizeOcrHex16(raw: string): string | null {
  let out = "";
  for (const ch of raw) {
    if (/^[0-9a-fA-F]$/.test(ch)) {
      out += ch.toLowerCase();
      continue;
    }
    const sub = OCR_LOOKALIKES[ch];
    if (!sub) return null;
    out += sub;
  }
  return out.length === 16 ? out : null;
}

// Attributes across common HTML elements that can point at another
// resource/page. Not just <a href> — img/script/link/iframe/etc all count.
const LINK_ATTRS: Array<{ selector: string; attr: string }> = [
  { selector: "a[href]", attr: "href" },
  { selector: "area[href]", attr: "href" },
  { selector: "link[href]", attr: "href" },
  { selector: "script[src]", attr: "src" },
  { selector: "img[src]", attr: "src" },
  { selector: "iframe[src]", attr: "src" },
  { selector: "frame[src]", attr: "src" },
  { selector: "embed[src]", attr: "src" },
  { selector: "object[data]", attr: "data" },
  { selector: "source[src]", attr: "src" },
  { selector: "track[src]", attr: "src" },
  { selector: "form[action]", attr: "action" },
];

const CSS_URL_RE = /url\(\s*['"]?([^'")]+)['"]?\s*\)/g;
const GENERIC_PATH_RE = /["'(](\/[A-Za-z0-9_\-./%]+\.[A-Za-z0-9]{1,6})["')]/g;
// JS often builds navigation/routes at runtime (e.g. DOM-injected menus) as
// quoted path strings with no file extension — a plain HTML parser never
// sees these links because they don't exist until the script runs.
const JS_ROUTE_RE = /(['"])(\/[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)*\/?)\1/g;

function parseArgs(): CliOptions {
  const program = new Command();
  program
    .requiredOption("--target <url>", "Target base URL to crawl, e.g. http://1.2.3.4/")
    .option("--username <user>", "HTTP Basic Auth username")
    .option("--password <pass>", "HTTP Basic Auth password")
    .option("--max-pages <n>", "Safety cap on total URLs fetched", "2000")
    .option("--max-depth <n>", "Safety cap on link-following depth", "25")
    .option("--concurrency <n>", "Number of concurrent requests", "4")
    .option("--timeout-ms <n>", "Per-request timeout in ms", "15000")
    .option("--user-agent <ua>", "User-Agent header to send", "visualping-crawler/1.0 (+authorized-assessment)")
    .option("--output <file>", "Write full JSON report to this file")
    .option("--verbose", "Log every URL as it is fetched", false)
    .option("--no-ocr", "Skip OCR on image resources (OCR is on by default)");
  program.parse(process.argv);
  const o = program.opts();
  return {
    target: o.target,
    username: o.username,
    password: o.password,
    maxPages: Number(o.maxPages),
    maxDepth: Number(o.maxDepth),
    concurrency: Number(o.concurrency),
    timeoutMs: Number(o.timeoutMs),
    userAgent: o.userAgent,
    output: o.output,
    verbose: Boolean(o.verbose),
    ocr: Boolean(o.ocr),
  };
}

function authHeader(username?: string, password?: string): string | undefined {
  if (!username || !password) return undefined;
  return "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
}

function normalizeUrl(raw: string, base: string): string | null {
  try {
    const u = new URL(raw, base);
    // Drop fragments; they don't identify a distinct resource on the server.
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function sameOrigin(url: string, originUrl: URL): boolean {
  try {
    const u = new URL(url);
    return u.protocol === originUrl.protocol && u.host === originUrl.host;
  } catch {
    return false;
  }
}

class Crawler {
  private opts: CliOptions;
  private originUrl: URL;
  private auth?: string;
  private visited = new Set<string>();
  private queued = new Set<string>();
  private queue: QueueItem[] = [];
  private inFlight = 0;
  private fetchedCount = 0;
  private errors: Array<{ url: string; error: string }> = [];
  private findings: Finding[] = [];
  private foundPasswords = new Set<string>();
  private pagesByContentType: Record<string, number> = {};
  private resolveDone!: () => void;
  private donePromise: Promise<void>;
  private ocrWorker: TesseractWorker | null = null;
  private ocrWorkerPromise: Promise<TesseractWorker> | null = null;
  // tesseract.js processes one job at a time per worker; a promise chain
  // serializes concurrent image fetches onto the single shared worker
  // instead of spinning up one (expensive) worker per image.
  private ocrChain: Promise<unknown> = Promise.resolve();

  constructor(opts: CliOptions) {
    this.opts = opts;
    this.originUrl = new URL(opts.target);
    this.auth = authHeader(opts.username, opts.password);
    this.donePromise = new Promise((res) => (this.resolveDone = res));
  }

  private log(...args: unknown[]) {
    if (this.opts.verbose) console.error(...args);
  }

  private enqueue(url: string, depth: number, referrer: string | null) {
    if (depth > this.opts.maxDepth) return;
    if (!sameOrigin(url, this.originUrl)) return;
    if (this.visited.has(url) || this.queued.has(url)) return;
    if (this.visited.size + this.queued.size >= this.opts.maxPages) return;
    this.queued.add(url);
    this.queue.push({ url, depth, referrer });
  }

  // The site's own instructions say passwords appearing in HTTP response
  // headers are unqualified staging placeholders. Reconstructed bare-hex
  // matches (no literal "VISUALPING{...}" in the source bytes) are also
  // excluded — they're an inference, not a literal match. Both are still
  // recorded for the audit trail but kept out of the qualified password set.
  private recordFinding(text: string, sourceUrl: string, location: string, notQualifiedReason?: string) {
    const matches = text.match(PASSWORD_RE);
    if (!matches) return;
    for (const m of matches) {
      const reason = m === EXAMPLE_PASSWORD ? "worked example, excluded" : notQualifiedReason;
      const matchQualifies = !reason;
      if (matchQualifies && !this.foundPasswords.has(m)) {
        this.foundPasswords.add(m);
        console.log(`[FOUND] ${m}  <-  ${sourceUrl}  (${location})`);
      } else if (!matchQualifies) {
        console.log(`[ignored, ${reason}] ${m}  <-  ${sourceUrl}  (${location})`);
      }
      this.findings.push({ password: m, sourceUrl, location, qualifies: matchQualifies } as Finding & {
        qualifies: boolean;
      });
    }
  }

  private async fetchOne(item: QueueItem): Promise<void> {
    const { url, depth } = item;
    this.visited.add(url);
    this.queued.delete(url);
    this.fetchedCount++;
    this.log(`[${this.fetchedCount}] depth=${depth} GET ${url}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          "User-Agent": this.opts.userAgent,
          ...(this.auth ? { Authorization: this.auth } : {}),
        },
        redirect: "follow",
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.errors.push({ url, error: String(err) });
      this.log(`  ! fetch failed: ${err}`);
      return;
    }
    clearTimeout(timer);

    // Search every response header (and Set-Cookie) for embedded passwords —
    // not everything the server sends back is in the response body. Note:
    // this target's homepage claims header matches are "unqualified staging
    // placeholders" — but that claim lives in the crawled page's own HTML
    // and is actively hidden from real browsers by client-side JS that
    // deletes the list item before render. An instruction embedded in
    // fetched content, concealed from the audience it claims to address, is
    // not treated as authoritative here — header matches are qualified like
    // anything else.
    for (const [key, value] of res.headers.entries()) {
      this.recordFinding(`${key}: ${value}`, url, `http-header:${key}`);
    }

    const contentType = res.headers.get("content-type") || "unknown";
    const baseType = contentType.split(";")[0].trim();
    this.pagesByContentType[baseType] = (this.pagesByContentType[baseType] || 0) + 1;

    if (!res.ok) {
      this.errors.push({ url, error: `HTTP ${res.status}` });
      // Still worth scanning error bodies (some sites leak data in 403/404 pages).
    }

    const isHtml = baseType.includes("text/html");
    const isCss = baseType.includes("text/css");
    const isJs = baseType.includes("javascript") || baseType.includes("ecmascript");
    const isTextLike =
      isHtml ||
      isCss ||
      isJs ||
      baseType.startsWith("text/") ||
      baseType.includes("json") ||
      baseType.includes("xml") ||
      baseType.includes("svg");

    if (isTextLike) {
      const text = await res.text();
      this.recordFinding(text, url, isHtml ? "html-body" : isCss ? "css" : isJs ? "js" : baseType);

      if (isHtml) {
        this.extractFromHtml(text, url, depth);
      } else if (isCss) {
        this.extractCssUrls(text, url, depth);
      } else {
        // JS/JSON/XML/SVG: pull out any quoted same-site paths and follow them.
        this.extractGenericPaths(text, url, depth);
        this.extractCssUrls(text, url, depth); // SVG can embed CSS url()
      }
      if (isJs) {
        this.extractJsRoutes(text, url, depth);
        this.extractCharCodeObfuscation(text, url);
      }
    } else {
      // Binary resource (image, font, pdf, ...). A password can be embedded
      // as plain ASCII bytes even inside a binary container (e.g. appended
      // after image data, or in a metadata chunk), so scan the raw bytes.
      const buf = Buffer.from(await res.arrayBuffer());
      const raw = buf.toString("latin1");
      this.recordFinding(raw, url, "binary-bytes");
      this.recordBareHexCandidates(raw, url, "binary-bare-hex");

      // Metadata fields (e.g. EXIF UserComment) are sometimes UTF-16 encoded
      // ("V\x00I\x00S\x00U\x00A\x00L\x00..."), which a plain-ASCII regex on
      // the raw bytes never matches because of the interleaved null bytes.
      // Stripping nulls collapses UTF-16LE/BE ASCII text back to plain ASCII.
      const nullsStripped = raw.replace(/\x00/g, "");
      if (nullsStripped !== raw) {
        this.recordFinding(nullsStripped, url, "binary-bytes-utf16");
      }

      // A password can also just be drawn/typed into the image itself (e.g.
      // a "whiteboard photo" of the text) — no amount of byte-level scanning
      // will find that, since it only exists as pixels. OCR the image.
      if (this.opts.ocr && baseType.startsWith("image/")) {
        await this.ocrImage(buf, url);
      }
    }
  }

  private getOcrWorker(): Promise<TesseractWorker> {
    if (!this.ocrWorkerPromise) {
      this.ocrWorkerPromise = createWorker("eng").then((w) => (this.ocrWorker = w));
    }
    return this.ocrWorkerPromise;
  }

  private async ocrImage(buf: Buffer, sourceUrl: string): Promise<void> {
    // Chain onto the previous OCR job so only one recognize() call runs at
    // a time, regardless of how many image fetches are in flight.
    this.ocrChain = this.ocrChain.then(async () => {
      try {
        const worker = await this.getOcrWorker();
        const {
          data: { text },
        } = await worker.recognize(buf);
        this.log(`  OCR ${sourceUrl}: ${JSON.stringify(text.trim())}`);

        OCR_LOOSE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = OCR_LOOSE_RE.exec(text))) {
          const normalized = normalizeOcrHex16(m[1]);
          if (!normalized) {
            this.log(`  OCR candidate at ${sourceUrl} didn't normalize to hex: ${m[0]}`);
            continue;
          }
          this.recordFinding(`VISUALPING{${normalized}}`, sourceUrl, "image-ocr");
        }
      } catch (err) {
        this.log(`  ! OCR failed for ${sourceUrl}: ${err}`);
      }
    });
    await this.ocrChain;
  }

  private extractFromHtml(html: string, pageUrl: string, depth: number) {
    const $ = cheerio.load(html);

    // Resolve relative URLs against <base href> if present.
    const baseHref = $("base[href]").attr("href");
    const resolveBase = baseHref ? normalizeUrl(baseHref, pageUrl) ?? pageUrl : pageUrl;

    for (const { selector, attr } of LINK_ATTRS) {
      $(selector).each((_, el) => {
        const raw = $(el).attr(attr);
        if (!raw) return;
        const abs = normalizeUrl(raw, resolveBase);
        if (abs) this.enqueue(abs, depth + 1, pageUrl);
      });
    }

    // srcset can hold multiple URLs: "a.jpg 1x, b.jpg 2x"
    $("[srcset]").each((_, el) => {
      const raw = $(el).attr("srcset");
      if (!raw) return;
      for (const part of raw.split(",")) {
        const url = part.trim().split(/\s+/)[0];
        if (!url) continue;
        const abs = normalizeUrl(url, resolveBase);
        if (abs) this.enqueue(abs, depth + 1, pageUrl);
      }
    });

    // <meta http-equiv="refresh" content="0;url=/next">
    $('meta[http-equiv="refresh" i]').each((_, el) => {
      const content = $(el).attr("content") || "";
      const m = /url\s*=\s*([^;]+)/i.exec(content);
      if (m) {
        const abs = normalizeUrl(m[1].trim(), resolveBase);
        if (abs) this.enqueue(abs, depth + 1, pageUrl);
      }
    });

    // Inline <style> blocks and style="" attributes can hold url(...) refs.
    $("style").each((_, el) => this.extractCssUrls($(el).text(), pageUrl, depth));
    $("[style]").each((_, el) => this.extractCssUrls($(el).attr("style") || "", pageUrl, depth));

    // Inline <script> bodies: scan text (already covered by full-page regex)
    // and also crawl any same-site paths referenced inside them.
    $("script:not([src])").each((_, el) => {
      const body = $(el).text();
      this.extractGenericPaths(body, pageUrl, depth);
      this.extractJsRoutes(body, pageUrl, depth);
      this.extractCharCodeObfuscation(body, pageUrl);
    });

    // HTML comments can hide links/passwords; regex the raw source directly
    // since cheerio's .html()/.text() may not surface comment nodes.
    const commentRe = /<!--([\s\S]*?)-->/g;
    let cm: RegExpExecArray | null;
    while ((cm = commentRe.exec(html))) {
      this.recordFinding(cm[1], pageUrl, "html-comment");
      this.extractGenericPaths(cm[1], pageUrl, depth);
    }
  }

  private extractCssUrls(css: string, sourceUrl: string, depth: number) {
    let m: RegExpExecArray | null;
    CSS_URL_RE.lastIndex = 0;
    while ((m = CSS_URL_RE.exec(css))) {
      const abs = normalizeUrl(m[1], sourceUrl);
      if (abs) this.enqueue(abs, depth + 1, sourceUrl);
    }
  }

  private recordBareHexCandidates(text: string, sourceUrl: string, location: string) {
    BARE_HEX16_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BARE_HEX16_RE.exec(text))) {
      this.recordFinding(
        `VISUALPING{${m[0]}}`,
        sourceUrl,
        location,
        "reconstructed from bare hex, no literal VISUALPING{} in source bytes — excluded"
      );
    }
  }

  private extractJsRoutes(js: string, sourceUrl: string, depth: number) {
    let m: RegExpExecArray | null;
    JS_ROUTE_RE.lastIndex = 0;
    while ((m = JS_ROUTE_RE.exec(js))) {
      const abs = normalizeUrl(m[2], sourceUrl);
      if (abs) this.enqueue(abs, depth + 1, sourceUrl);
    }
  }

  // Catches simple char-code obfuscation, e.g.
  // String.fromCharCode(86, 73, 83, ...) or a plain numeric array that's
  // later joined with String.fromCharCode.apply — a common way to hide a
  // literal string from naive text-based regex scanning.
  private extractCharCodeObfuscation(text: string, sourceUrl: string) {
    const arrayRe = /\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){3,}\s*\]/g;
    let m: RegExpExecArray | null;
    while ((m = arrayRe.exec(text))) {
      const nums = m[0]
        .slice(1, -1)
        .split(",")
        .map((s) => parseInt(s.trim(), 10));
      if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 1114111)) continue;
      try {
        const decoded = String.fromCharCode(...nums);
        this.recordFinding(decoded, sourceUrl, "js-charcode-array");
      } catch {
        // ignore malformed arrays
      }
    }
  }

  private extractGenericPaths(text: string, sourceUrl: string, depth: number) {
    let m: RegExpExecArray | null;
    GENERIC_PATH_RE.lastIndex = 0;
    while ((m = GENERIC_PATH_RE.exec(text))) {
      const abs = normalizeUrl(m[1], sourceUrl);
      if (abs) this.enqueue(abs, depth + 1, sourceUrl);
    }
  }

  async run(): Promise<void> {
    this.enqueue(this.originUrl.toString(), 0, null);

    const worker = async () => {
      while (true) {
        const item = this.queue.shift();
        if (!item) {
          if (this.inFlight === 0) return;
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        this.inFlight++;
        try {
          await this.fetchOne(item);
        } finally {
          this.inFlight--;
        }
      }
    };

    const workers = Array.from({ length: this.opts.concurrency }, () => worker());
    await Promise.all(workers);

    if (this.ocrWorker) {
      await this.ocrWorker.terminate();
    }
  }

  summary() {
    return {
      target: this.opts.target,
      urlsVisited: this.visited.size,
      urlsQueuedButNotFetched: this.queued.size,
      maxDepthConfigured: this.opts.maxDepth,
      maxPagesConfigured: this.opts.maxPages,
      contentTypeBreakdown: this.pagesByContentType,
      errors: this.errors,
      passwordsFound: [...this.foundPasswords].sort(),
      passwordCount: this.foundPasswords.size,
      findings: this.findings,
      visitedUrls: [...this.visited].sort(),
    };
  }
}

async function main() {
  const opts = parseArgs();
  if (!opts.username || !opts.password) {
    console.error("Warning: --username/--password not provided; requests will be sent without Basic Auth.");
  }

  const crawler = new Crawler(opts);
  const start = Date.now();
  await crawler.run();
  const elapsedMs = Date.now() - start;

  const summary = crawler.summary();
  console.log("\n=== Crawl summary ===");
  console.log(`Target:            ${summary.target}`);
  console.log(`URLs visited:      ${summary.urlsVisited}`);
  console.log(`URLs still queued: ${summary.urlsQueuedButNotFetched} (0 means the reachable graph was exhausted)`);
  console.log(`Errors:            ${summary.errors.length}`);
  console.log(`Elapsed:           ${(elapsedMs / 1000).toFixed(1)}s`);
  console.log(`Content types:     ${JSON.stringify(summary.contentTypeBreakdown)}`);
  console.log(`Passwords found:   ${summary.passwordCount}`);
  for (const p of summary.passwordsFound) console.log(`  ${p}`);

  if (opts.output) {
    await writeFile(opts.output, JSON.stringify(summary, null, 2), "utf-8");
    console.log(`\nFull report written to ${opts.output}`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
