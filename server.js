const http = require("http");
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = parseInt(process.env.PORT || "7860", 10);
const HOST = "0.0.0.0";
const TEMP_DIR = path.join(os.tmpdir(), "streamgrab_cloud");
const VERSION = "2.6.0";

const PROBE_TIMEOUT_MS = 30 * 1000;
const PROBE_CACHE_TTL_MS = 3 * 60 * 1000;
const JOB_MAX_AGE_MS = 30 * 60 * 1000;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

fs.mkdirSync(TEMP_DIR, { recursive: true });

function hasBinary(cmd) {
  for (const flag of ["--version", "-version"]) {
    try {
      execSync(`${cmd} ${flag}`, { stdio: "ignore" });
      return true;
    } catch {
      // try next flag
    }
  }
  return false;
}

const BIN_STATUS = {
  ytdlp: hasBinary("yt-dlp"),
  ffmpeg: hasBinary("ffmpeg")
};

// yt-dlp goes stale fast (sites break weekly). Try a background self-update
// once at boot; failures are ignored (read-only fs, offline, etc.).
if (BIN_STATUS.ytdlp) {
  try {
    const upd = spawn("yt-dlp", ["-U"], { stdio: "ignore", detached: true });
    upd.unref();
  } catch {
    // ignore
  }
}

const jobs = new Map();
const probeCache = new Map(); // url -> { at, result }
const probeInflight = new Map(); // url -> Promise

function sanitize(name, maxLen = 85) {
  return (name || "video")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen) || "video";
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function writeTempCookies(cookiesTxt) {
  if (!cookiesTxt || typeof cookiesTxt !== "string" || !cookiesTxt.trim()) {
    return null;
  }
  const cookiePath = path.join(
    TEMP_DIR,
    `ck_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`
  );
  fs.writeFileSync(cookiePath, cookiesTxt, { encoding: "utf8", mode: 0o600 });
  return cookiePath;
}

function removeFileQuietly(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function cleanupJobDir(jobDir) {
  if (!jobDir) return;
  try {
    fs.rmSync(jobDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

// Turn raw yt-dlp stderr into a short, human message. Never leak the raw
// "ERROR: Unsupported URL: https://..." line to the UI again.
function friendlyError(msg) {
  const m = String(msg || "");
  if (/DRM|Widevine|protected content/i.test(m)) {
    return "This video is DRM-protected and cannot be downloaded.";
  }
  if (/Sign in to confirm|not a bot|login required|cookies|Failed to extract any player response/i.test(m)) {
    return "This site needs you signed in. Sign in in Chrome, then try again.";
  }
  if (/Unsupported URL|No video formats found|no video found|Unable to extract/i.test(m)) {
    return "UNSUPPORTED_SITE";
  }
  if (/HTTP Error 403|Forbidden/i.test(m)) {
    return "The site blocked the cloud server (403). Play the video in the tab and use the 'Detected on Screen' download instead.";
  }
  if (/HTTP Error 404/i.test(m)) {
    return "Video not found on that page (404). It may have been removed.";
  }
  if (/timed out|timeout|PROBE_TIMEOUT/i.test(m)) {
    return "The site took too long to answer. Try again, or play the video and use 'Detected on Screen'.";
  }
  const cleanErr = m
    .split("\n")
    .filter((l) => l.trim().startsWith("ERROR:"))
    .pop();
  if (cleanErr) return cleanErr.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, "").trim();
  return "No downloadable video found on this page.";
}

// ---------------------------------------------------------------------------
// Fallback page scraper: for sites yt-dlp has no extractor for (Movibox etc.)
// we fetch the page like a browser and hunt for a direct stream URL in the
// HTML / inline JSON / meta tags / embed iframes. If we find an .m3u8/.mp4,
// yt-dlp CAN download that direct URL even though the page URL itself is
// "unsupported".
// ---------------------------------------------------------------------------
function unescapeMediaUrl(raw) {
  return raw
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u003d/gi, "=")
    .replace(/&amp;/g, "&")
    .trim()
    .replace(/["'\\]+$/, "");
}

function guessKind(u) {
  return /\.m3u8($|[?#])/i.test(u) ? "hls" : /\.mpd($|[?#])/i.test(u) ? "dash" : "file";
}

function extractStreamUrlsFromHtml(html, baseUrl) {
  const found = [];
  const push = (u, kindHint) => {
    if (!u) return;
    try {
      const abs = new URL(unescapeMediaUrl(u), baseUrl).href;
      if (!/^https?:\/\//i.test(abs)) return;
      if (found.some((f) => f.url === abs)) return;
      found.push({ url: abs, kind: kindHint || guessKind(abs) });
    } catch {
      // ignore
    }
  };

  let m;
  // og:video / twitter stream meta tags (highest confidence)
  const metaRe =
    /<meta[^>]+(?:property|name)=["'](?:og:video(?::secure_url)?|twitter:player:stream)["'][^>]+content=["']([^"']+)["']/gi;
  while ((m = metaRe.exec(html))) push(m[1], "file");

  // <video src> and <source src>
  const srcRe = /<(?:video|source)[^>]+src=["']([^"']+)["']/gi;
  while ((m = srcRe.exec(html))) push(m[1]);

  // Any direct media URL anywhere in HTML / inline JSON
  const urlRe = /https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:m3u8|mp4|mpd)(?:\?[^\s"'<>\\]*)?/gi;
  while ((m = urlRe.exec(html))) push(m[0]);

  // "file":"..." / "source":"..." style player configs
  const cfgRe = /["'](?:file|source|src|url)["']\s*:\s*["']([^"']+\.(?:m3u8|mp4)(?:\?[^"']*)?)["']/gi;
  while ((m = cfgRe.exec(html))) push(m[1]);

  const rank = { hls: 0, file: 1, dash: 2 };
  found.sort((a, b) => (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3));
  return found;
}

function extractTitleFromHtml(html, fallback) {
  const og = html.match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i
  );
  if (og) return og[1].replace(/&amp;/g, "&").trim();
  const t = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (t) return t[1].replace(/&amp;/g, "&").trim();
  return fallback || "Video";
}

function extractEmbedUrls(html, baseUrl) {
  const embeds = [];
  const re = /<iframe[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const abs = new URL(m[1], baseUrl).href;
      if (/embed|player|stream|watch|video/i.test(abs)) embeds.push(abs);
    } catch {
      // ignore
    }
  }
  return embeds.slice(0, 2);
}

async function fetchHtml(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,*/*",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") || "";
    if (!/html|xml|json|text/i.test(ct)) return null;
    const html = (await resp.text()).slice(0, 2 * 1024 * 1024);
    return { html, finalUrl: resp.url || url };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeForStream(pageUrl) {
  const first = await fetchHtml(pageUrl);
  if (!first) return null;

  let candidates = extractStreamUrlsFromHtml(first.html, first.finalUrl);
  const title = extractTitleFromHtml(first.html, "Video");

  if (!candidates.length) {
    for (const embedUrl of extractEmbedUrls(first.html, first.finalUrl)) {
      const embed = await fetchHtml(embedUrl);
      if (!embed) continue;
      candidates = extractStreamUrlsFromHtml(embed.html, embed.finalUrl);
      if (candidates.length) break;
    }
  }

  if (!candidates.length) return null;
  return { directUrl: candidates[0].url, kind: candidates[0].kind, title, pageUrl };
}

async function probeHlsQualities(m3u8Url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(m3u8Url, {
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA }
    });
    clearTimeout(timer);
    if (!resp.ok) return [];
    const text = await resp.text();
    if (!text.includes("#EXTM3U")) return [];
    const heights = new Set();
    const re = /RESOLUTION=\d+x(\d+)/gi;
    let m;
    while ((m = re.exec(text))) heights.add(parseInt(m[1], 10));
    return Array.from(heights).sort((a, b) => b - a);
  } catch {
    return [];
  }
}

function buildFormatOptions(info) {
  const rawFormats = Array.isArray(info.formats) ? info.formats : [];
  const heights = new Set();
  let hasNativeWebm = false;

  for (const f of rawFormats) {
    if (f.ext === "mhtml" || f.protocol === "mhtml") continue;
    if (f.vcodec && f.vcodec !== "none" && f.height) {
      heights.add(f.height);
      if (f.ext === "webm") hasNativeWebm = true;
    }
  }

  const sortedHeights = Array.from(heights).sort((a, b) => b - a);
  const options = [
    {
      label: "Best Available",
      note: "Auto-merged video + audio",
      preset: "best",
      container: "mp4",
      isAudio: false
    }
  ];

  const targetRes = [2160, 1440, 1080, 720, 480, 360];
  for (const h of targetRes) {
    if (sortedHeights.some((sh) => sh === h || (h === 2160 && sh >= 2000))) {
      options.push({
        label: h === 2160 ? "4K (2160p)" : h === 1440 ? "2K (1440p)" : `${h}p HD`,
        note: "MP4 Merged",
        preset: `${h}p`,
        container: "mp4",
        isAudio: false
      });
    }
  }

  if (hasNativeWebm) {
    options.push({
      label: "Best Quality (WebM)",
      note: "VP9 / Opus",
      preset: "best_webm",
      container: "webm",
      isAudio: false
    });
  }

  options.push(
    {
      label: "Best Quality (MKV)",
      note: "Lossless container",
      preset: "best",
      container: "mkv",
      isAudio: false
    },
    {
      label: "Audio Only (MP3)",
      note: "High quality audio",
      preset: "audio_mp3",
      container: "mp3",
      isAudio: true
    },
    {
      label: "Audio Only (M4A)",
      note: "AAC native audio",
      preset: "audio_m4a",
      container: "m4a",
      isAudio: true
    }
  );

  return options;
}

function buildDirectFormatOptions(heights) {
  const options = [
    {
      label: "Best Available",
      note: "Direct stream, merged to MP4",
      preset: "best",
      container: "mp4",
      isAudio: false
    }
  ];
  for (const h of [1080, 720, 480, 360]) {
    if ((heights || []).some((sh) => sh >= h)) {
      options.push({
        label: `${h}p HD`,
        note: "MP4",
        preset: `${h}p`,
        container: "mp4",
        isAudio: false
      });
    }
  }
  options.push({
    label: "Audio Only (MP3)",
    note: "High quality audio",
    preset: "audio_mp3",
    container: "mp3",
    isAudio: true
  });
  return options;
}

function runYtDlpJson(targetUrl, cookiePath, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const args = [
      "-J",
      "--ignore-no-formats-error",
      "--no-playlist",
      "--no-warnings",
      "--socket-timeout", "10",
      "--retries", "2",
      "--extractor-retries", "2",
      ...extraArgs
    ];
    if (cookiePath) {
      args.push("--cookies", cookiePath);
    }
    args.push(targetUrl);

    const proc = spawn("yt-dlp", args);
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    // Hard timeout: a hung extractor used to make the popup spin for minutes.
    const killer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, PROBE_TIMEOUT_MS);

    proc.stdout.on("data", (d) => {
      stdout += d.toString();
      if (stdout.length > 20 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024);
    });
    proc.stderr.on("data", (d) => (stderr += d.toString()));

    proc.on("error", () => {
      clearTimeout(killer);
      reject(new Error("yt-dlp binary missing in container."));
    });

    proc.on("close", (code) => {
      clearTimeout(killer);
      if (timedOut) return reject(new Error("PROBE_TIMEOUT"));
      if (code !== 0 || !stdout.trim()) {
        return reject(new Error(stderr || "Probe failed"));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("Failed to parse media metadata."));
      }
    });
  });
}

async function probeUrlUncached(targetUrl, cookiesTxt) {
  const cookiePath = writeTempCookies(cookiesTxt);
  try {
    let info;
    try {
      info = await runYtDlpJson(targetUrl, cookiePath);
    } catch (firstErr) {
      if (/youtube\.com|youtu\.be/i.test(targetUrl)) {
        try {
          info = await runYtDlpJson(targetUrl, cookiePath, [
            "--extractor-args",
            "youtube:player_client=tv,web_safari,mweb"
          ]);
        } catch {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }

    if (info && (info.is_drm || info.drm)) {
      throw new Error("This video is DRM-protected and cannot be downloaded.");
    }
    if (!info || (!Array.isArray(info.formats) && !info.url)) {
      throw new Error("Unsupported URL");
    }

    return {
      url: targetUrl,
      title: info.title || "Video",
      duration: info.duration || 0,
      formats: buildFormatOptions(info)
    };
  } catch (err) {
    // ---- Fallback: scrape the page for a direct stream (Movibox & co.) ----
    if (/Unsupported URL|Unable to extract|No video formats|HTTP Error 404/i.test(err.message || "")) {
      const scraped = await scrapeForStream(targetUrl).catch(() => null);
      if (scraped) {
        const heights =
          scraped.kind === "hls" ? await probeHlsQualities(scraped.directUrl) : [];
        return {
          url: scraped.directUrl,
          pageUrl: scraped.pageUrl,
          viaFallback: true,
          title: scraped.title,
          duration: 0,
          formats: buildDirectFormatOptions(heights)
        };
      }
    }
    if (
      /HTTP Error 404/i.test(err.message || "") &&
      !/youtube\.com|youtu\.be/i.test(targetUrl)
    ) {
      throw new Error("UNSUPPORTED_SITE");
    }
    throw new Error(friendlyError(err.message));
  } finally {
    removeFileQuietly(cookiePath);
  }
}

async function probeUrl(targetUrl, cookiesTxt) {
  // Cache + de-dupe: re-probing the same URL on every popup poll was a
  // big reason everything felt slow.
  const cached = probeCache.get(targetUrl);
  if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) {
    return cached.result;
  }
  if (probeInflight.has(targetUrl)) return probeInflight.get(targetUrl);

  const p = probeUrlUncached(targetUrl, cookiesTxt)
    .then((result) => {
      probeCache.set(targetUrl, { at: Date.now(), result });
      if (probeCache.size > 60) {
        probeCache.delete(probeCache.keys().next().value);
      }
      return result;
    })
    .finally(() => probeInflight.delete(targetUrl));

  probeInflight.set(targetUrl, p);
  return p;
}

function startDownloadJob({ url, formatPreset = "best", container = "mp4", title = "Video", cookiesTxt }) {
  for (const [oldId, oldJob] of jobs.entries()) {
    if (oldJob.status === "error" || oldJob.status === "cancelled" || oldJob.served) {
      cleanupJobDir(oldJob.jobDir);
      jobs.delete(oldId);
    }
  }

  const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const safeTitle = sanitize(title);
  const jobDir = path.join(TEMP_DIR, id);
  fs.mkdirSync(jobDir, { recursive: true });

  const cookiePath = writeTempCookies(cookiesTxt);

  const job = {
    id,
    jobDir,
    title: safeTitle,
    container: container || "mp4",
    percent: 0,
    totalSize: "",
    speed: "",
    status: "starting",
    filePath: null,
    outputFilename: `${safeTitle}.${container || "mp4"}`,
    served: false,
    error: null,
    pid: null,
    createdAt: Date.now()
  };
  jobs.set(id, job);

  runDownloadAttempt(job, url, { formatPreset, container, cookiePath, retried: false });
  return job;
}

function runDownloadAttempt(job, targetUrl, { formatPreset, container, cookiePath, retried }) {
  const outTemplate = path.join(job.jobDir, `${job.title}.%(ext)s`);

  const args = [
    "--newline",
    "--progress",
    "--no-playlist",
    "--no-warnings",
    "--no-part",
    "--socket-timeout", "10",
    "--retries", "3",
    "--fragment-retries", "3",
    // Speed: parallel HLS/DASH fragments + chunked HTTP downloads.
    // Single-threaded fragment download was the main "onek time lage" cause.
    "--concurrent-fragments", "8",
    "--http-chunk-size", "10485760",
    "--buffer-size", "16384",
    "-o",
    outTemplate
  ];

  if (cookiePath) {
    args.push("--cookies", cookiePath);
  }

  if (/youtube\.com|youtu\.be/i.test(targetUrl)) {
    args.push("--extractor-args", "youtube:player_client=tv,web_safari,default");
  }

  let outExt = container || "mp4";

  if (formatPreset === "audio_mp3") {
    outExt = "mp3";
    args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
  } else if (formatPreset === "audio_m4a") {
    outExt = "m4a";
    args.push("-x", "--audio-format", "m4a", "--audio-quality", "0");
  } else if (formatPreset === "best_webm") {
    outExt = "webm";
    args.push("-f", "bv*[ext=webm]+ba[ext=webm]/b[ext=webm]/bv*+ba/b", "--merge-output-format", "webm");
  } else {
    const heightMatch = (formatPreset || "").match(/^(\d+)p$/);
    if (heightMatch) {
      const h = heightMatch[1];
      args.push("-f", `bv*[height<=${h}]+ba/b[height<=${h}]/bv*+ba/b`);
    } else {
      args.push("-f", "bv*+ba/b");
    }
    args.push("--merge-output-format", outExt);
  }

  job.container = outExt;
  job.outputFilename = `${job.title}.${outExt}`;

  try {
    const origin = new URL(targetUrl).origin;
    args.push("--referer", `${origin}/`);
  } catch {
    // ignore
  }

  args.push(targetUrl);

  // detached: own process group, so Cancel kills yt-dlp AND its ffmpeg child
  const proc = spawn("yt-dlp", args, { detached: true });
  job.pid = proc.pid;
  job.status = "downloading";

  let stderrTail = "";

  const parseProgressLine = (line) => {
    const dlMatch = line.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*([\d.\w]+)(?:\s+at\s+([\d.\w/]+))?/);
    if (dlMatch) {
      job.status = "downloading";
      job.percent = Math.min(99, Math.round(parseFloat(dlMatch[1])));
      job.totalSize = dlMatch[2] || job.totalSize;
      job.speed = dlMatch[3] || job.speed;
      return;
    }
    const fragMatch = line.match(/Downloading fragment\s+(\d+)\s+of\s+(\d+)/i);
    if (fragMatch) {
      job.status = "downloading";
      const pct = Math.round((parseInt(fragMatch[1], 10) / parseInt(fragMatch[2], 10)) * 100);
      job.percent = Math.max(job.percent, Math.min(99, pct));
      return;
    }
    if (/\[Merger\]|\[ExtractAudio\]|Merging formats/i.test(line)) {
      job.status = "merging";
      job.percent = 99;
    }
    if (line.trim().startsWith("ERROR:")) {
      stderrTail = line.trim();
    }
  };

  proc.stdout.on("data", (chunk) => {
    chunk.toString().split(/\r?\n/).forEach(parseProgressLine);
  });

  proc.stderr.on("data", (chunk) => {
    chunk.toString().split(/\r?\n/).forEach(parseProgressLine);
  });

  proc.on("error", (err) => {
    removeFileQuietly(cookiePath);
    job.status = "error";
    job.error = err.message;
    cleanupJobDir(job.jobDir);
  });

  proc.on("close", async (code) => {
    if (job.status === "cancelled") {
      removeFileQuietly(cookiePath);
      cleanupJobDir(job.jobDir);
      return;
    }

    if (code === 0) {
      removeFileQuietly(cookiePath);
      let files = [];
      try {
        files = fs.readdirSync(job.jobDir).filter((f) => !f.endsWith(".part") && !f.endsWith(".ytdl"));
      } catch {
        // ignore
      }
      if (files.length > 0) {
        job.filePath = path.join(job.jobDir, files[0]);
        job.outputFilename = files[0];
        job.status = "completed";
        job.percent = 100;
        job.speed = "Ready";
        setTimeout(() => {
          cleanupJobDir(job.jobDir);
          jobs.delete(job.id);
        }, 5 * 60 * 1000);
        return;
      }
    }

    // ---- One retry via the page scraper for unsupported page URLs ----
    if (!retried && /Unsupported URL/i.test(stderrTail)) {
      const scraped = await scrapeForStream(targetUrl).catch(() => null);
      if (scraped && scraped.directUrl !== targetUrl) {
        job.status = "starting";
        job.percent = 0;
        runDownloadAttempt(job, scraped.directUrl, {
          formatPreset,
          container,
          cookiePath,
          retried: true
        });
        return;
      }
    }

    removeFileQuietly(cookiePath);
    job.status = "error";
    job.error = friendlyError(stderrTail || "Download failed on cloud server.");
    if (job.error === "UNSUPPORTED_SITE") {
      job.error =
        "This site is not supported by the cloud engine. Play the video in the tab, then download it from 'Detected on Screen'.";
    }
    cleanupJobDir(job.jobDir);
  });
}

// Sweep stale jobs so /tmp never fills up on long-running instances
setInterval(() => {
  const now = Date.now();
  for (const [jobId, job] of jobs.entries()) {
    if (now - (job.createdAt || now) > JOB_MAX_AGE_MS) {
      if (job.pid) {
        try {
          process.kill(-job.pid, "SIGKILL");
        } catch {
          try {
            process.kill(job.pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      cleanupJobDir(job.jobDir);
      jobs.delete(jobId);
    }
  }
}, 5 * 60 * 1000).unref();

function getMimeForExt(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mkv") return "video/x-matroska";
  if (ext === ".mp3") return "audio/mpeg";
  if (ext === ".m4a") return "audio/mp4";
  return "application/octet-stream";
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    return sendJson(res, 200, { ok: true });
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  try {
    if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/health")) {
      return sendJson(res, 200, {
        ok: true,
        mode: "cloud",
        version: VERSION,
        ytdlp: BIN_STATUS.ytdlp,
        ffmpeg: BIN_STATUS.ffmpeg
      });
    }

    if (req.method === "GET" && reqUrl.pathname === "/jobs") {
      const publicJobs = Array.from(jobs.values())
        .reverse()
        .slice(0, 15)
        .map(({ filePath, jobDir, pid, ...rest }) => rest);
      return sendJson(res, 200, { ok: true, jobs: publicJobs });
    }

    if ((req.method === "GET" || req.method === "HEAD") && reqUrl.pathname.startsWith("/file/")) {
      const jobId = reqUrl.pathname.slice("/file/".length);
      const job = jobs.get(jobId);
      if (!job || !job.filePath || !fs.existsSync(job.filePath)) {
        res.writeHead(404, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" });
        res.end("File not ready or expired.");
        return;
      }

      const stat = fs.statSync(job.filePath);
      const encodedName = encodeURIComponent(job.outputFilename);
      const mime = getMimeForExt(job.outputFilename);

      res.writeHead(200, {
        "Content-Type": mime,
        "Content-Length": stat.size,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodedName}`,
        "Access-Control-Allow-Origin": "*"
      });

      if (req.method === "HEAD") {
        res.end();
        return;
      }

      const rs = fs.createReadStream(job.filePath);
      rs.on("end", () => {
        job.served = true;
        setTimeout(() => {
          cleanupJobDir(job.jobDir);
        }, 3000);
      });
      rs.on("error", () => {
        cleanupJobDir(job.jobDir);
      });
      rs.pipe(res);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/probe") {
      const body = await readBody(req);
      if (!body.url) return sendJson(res, 400, { ok: false, error: "URL is required." });
      const result = await probeUrl(body.url, body.cookiesTxt);
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === "POST" && reqUrl.pathname === "/download") {
      const body = await readBody(req);
      if (!body.url) return sendJson(res, 400, { ok: false, error: "URL is required." });
      const job = startDownloadJob(body);
      const { filePath, jobDir, pid, ...publicJob } = job;
      return sendJson(res, 200, { ok: true, job: publicJob });
    }

    if (req.method === "POST" && reqUrl.pathname === "/cancel") {
      const body = await readBody(req);
      const job = jobs.get(body.jobId);
      if (job && job.pid) {
        job.status = "cancelled";
        try {
          process.kill(-job.pid, "SIGKILL");
        } catch {
          try {
            process.kill(job.pid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        cleanupJobDir(job.jobDir);
      }
      return sendJson(res, 200, { ok: true });
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err.message || "Server error" });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`StreamGrab Pro Cloud Engine v${VERSION} listening on http://${HOST}:${PORT}`);
});
