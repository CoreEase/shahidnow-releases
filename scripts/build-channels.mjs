import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const [inputPath = "input.json", translationsPath = "data/channel-translations.json", outDir = "assets/channels"] = process.argv.slice(2);

const LANGUAGES = ["en", "zh", "hi", "es", "ar", "fr", "bn", "pt", "ru", "ur"];
const ORDER = ["General", "Music", "Religious"];
const EXCLUDED_TAGS = new Set(["geo-blocked"]);
const BLOCKED_STATUSES = new Set([401, 403, 407, 451]);
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS ?? 12000);
const CONCURRENCY = Number(process.env.CHECK_CONCURRENCY ?? 24);
const MIN_KEPT = Number(process.env.MIN_KEPT ?? 10);
const MIN_LOGO_SIZE = 32;
const MAX_PLAYLIST_DEPTH = 3;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

class CheckError extends Error {
  constructor(reason, detail = "") {
    super(detail ? `${reason}: ${detail}` : reason);
    this.reason = reason;
  }
}

const cleanName = (raw) => {
  const name = raw.includes('",') ? raw.slice(raw.lastIndexOf('",') + 2) : raw;
  return name
    .replace(/\(.*?\)/g, "")
    .replace(/\[.*?\]/g, "")
    .replace(/\{.*?\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
};

const tagsOf = (raw) => [...raw.matchAll(/\[(.*?)\]/g)].map((m) => m[1].trim().toLowerCase().replace(/\s+/g, "-"));

const makeId = (name) => {
  const id = name
    .toLowerCase()
    .replace(/\+/g, " plus ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return id || `ch-${createHash("sha1").update(name).digest("hex").slice(0, 10)}`;
};

const isHttps = (url) => typeof url === "string" && url.startsWith("https://");

const request = async (url, { headers = {}, maxBytes = 2 * 1024 * 1024 } = {}) => {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "User-Agent": USER_AGENT, Accept: "*/*", ...headers },
      });
      if (BLOCKED_STATUSES.has(response.status)) {
        await response.body?.cancel();
        throw new CheckError("blocked", `HTTP ${response.status}`);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new CheckError("dead", `HTTP ${response.status}`);
      }
      const body = await readLimited(response, maxBytes);
      return { url: response.url || url, contentType: response.headers.get("content-type") ?? "", body };
    } catch (error) {
      if (error instanceof CheckError) throw error;
      lastError = error;
    }
  }
  const timedOut = lastError?.name === "TimeoutError" || lastError?.name === "AbortError";
  throw new CheckError(timedOut ? "timeout" : "unreachable", lastError?.cause?.code ?? lastError?.message ?? "");
};

const readLimited = async (response, maxBytes) => {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(size, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, out.length - offset);
    out.set(part, offset);
    offset += part.length;
    if (offset >= out.length) break;
  }
  return out;
};

const decoder = new TextDecoder();

const playlistLines = (text) =>
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

const firstVariant = (lines) => {
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].startsWith("#")) return lines[j];
    }
  }
  return null;
};

const usesDrm = (lines) =>
  lines.some(
    (line) =>
      line.startsWith("#EXT-X-KEY") &&
      (/METHOD=SAMPLE-AES/i.test(line) || /KEYFORMAT="?(com\.widevine|com\.microsoft\.playready|com\.apple\.streamingkeydelivery)/i.test(line)),
  );

const checkStream = async (url, depth = 0) => {
  if (!isHttps(url)) throw new CheckError("insecure_stream", url);
  if (depth > MAX_PLAYLIST_DEPTH) throw new CheckError("invalid_playlist", "too many nested playlists");
  const playlist = await request(url, { headers: { Accept: "application/vnd.apple.mpegurl, */*" } });
  if (!isHttps(playlist.url)) throw new CheckError("insecure_stream", playlist.url);
  const lines = playlistLines(decoder.decode(playlist.body));
  if (lines[0] !== "#EXTM3U") throw new CheckError("invalid_playlist", playlist.contentType);
  if (usesDrm(lines)) throw new CheckError("drm");
  const variant = firstVariant(lines);
  if (variant) return checkStream(new URL(variant, playlist.url).href, depth + 1);
  const segments = lines.filter((line) => !line.startsWith("#"));
  if (segments.length === 0) throw new CheckError("empty_playlist");
  const segmentUrl = new URL(segments.at(-1), playlist.url).href;
  if (!isHttps(segmentUrl)) throw new CheckError("insecure_stream", segmentUrl);
  const segment = await request(segmentUrl, { headers: { Range: "bytes=0-4095" }, maxBytes: 4096 });
  if (segment.contentType.includes("text/html") || segment.body.length === 0) throw new CheckError("dead", "segment is not media");
};

const readUInt16BE = (b, o) => (b[o] << 8) | b[o + 1];
const readUInt16LE = (b, o) => b[o] | (b[o + 1] << 8);
const readUInt24LE = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const readUInt32BE = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

const jpegSize = (b) => {
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) {
      o++;
      continue;
    }
    const marker = b[o + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      o += marker === 0xff ? 1 : 2;
      continue;
    }
    const length = readUInt16BE(b, o + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: readUInt16BE(b, o + 7), height: readUInt16BE(b, o + 5) };
    }
    o += 2 + length;
  }
  return null;
};

const webpSize = (b) => {
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 ") return { width: readUInt16LE(b, 26) & 0x3fff, height: readUInt16LE(b, 28) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") return { width: readUInt24LE(b, 24) + 1, height: readUInt24LE(b, 27) + 1 };
  return null;
};

const imageInfo = (b) => {
  if (b.length < 32) return null;
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG") return { format: "png", width: readUInt32BE(b, 16), height: readUInt32BE(b, 20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    const size = jpegSize(b);
    return size ? { format: "jpeg", ...size } : null;
  }
  if (ascii(b, 0, 3) === "GIF") return { format: "gif", width: readUInt16LE(b, 6), height: readUInt16LE(b, 8) };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    const size = webpSize(b);
    return size ? { format: "webp", ...size } : null;
  }
  if (ascii(b, 4, 4) === "ftyp" && /avif|avis|heic|mif1/.test(ascii(b, 8, 4))) return { format: "avif", width: null, height: null };
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return { format: "ico", width: b[6] || 256, height: b[7] || 256 };
  if (ascii(b, 0, 2) === "BM") {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { format: "bmp", width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
  }
  const head = decoder.decode(b.subarray(0, 4096)).trimStart().toLowerCase();
  if ((head.startsWith("<svg") || head.startsWith("<?xml")) && head.includes("<svg")) return { format: "svg", width: null, height: null };
  return null;
};

const logoCache = new Map();

const checkLogo = (url) => {
  if (!logoCache.has(url)) logoCache.set(url, verifyLogo(url));
  return logoCache.get(url);
};

const verifyLogo = async (url) => {
  if (!url) throw new CheckError("logo_missing");
  if (!isHttps(url)) throw new CheckError("insecure_logo", url);
  let image;
  try {
    image = await request(url, { headers: { Accept: "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8" }, maxBytes: 5 * 1024 * 1024 });
  } catch (error) {
    throw new CheckError(error.reason === "blocked" ? "logo_blocked" : "logo_dead", error.message);
  }
  if (/\/removed\.(png|jpg)$/i.test(new URL(image.url).pathname)) throw new CheckError("logo_missing", "removed by host");
  const info = imageInfo(image.body);
  if (!info) throw new CheckError("logo_invalid", image.contentType);
  if (info.width !== null && (info.width < MIN_LOGO_SIZE || info.height < MIN_LOGO_SIZE)) {
    throw new CheckError("logo_too_small", `${info.width}x${info.height}`);
  }
};

const runPool = async (items, worker) => {
  let index = 0;
  const next = async () => {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, next));
};

const collect = (raw) => {
  const channels = raw.channels ?? {};
  const categories = [...ORDER.filter((c) => c in channels), ...Object.keys(channels).filter((c) => !ORDER.includes(c))];
  return categories.flatMap((category) => (channels[category] ?? []).map((ch) => ({ ...ch, category })));
};

const main = async () => {
  const raw = JSON.parse(await readFile(inputPath, "utf-8"));
  const translations = JSON.parse(await readFile(translationsPath, "utf-8").catch(() => "{}"));
  const entries = collect(raw);

  const excluded = [];
  const candidates = [];
  const seenStreams = new Set();

  for (const ch of entries) {
    const rawName = ch.name ?? "";
    const name = cleanName(rawName);
    const streamUrl = (ch.url ?? "").trim();
    const imageUrl = (ch.logo ?? "").trim();
    const reject = (reason) => excluded.push({ name: name || rawName, reason, stream_url: streamUrl });
    if (!name) {
      reject("no_name");
      continue;
    }
    if (seenStreams.has(streamUrl)) continue;
    seenStreams.add(streamUrl);
    if (!isHttps(streamUrl)) {
      reject("insecure_stream");
      continue;
    }
    if (!imageUrl) {
      reject("logo_missing");
      continue;
    }
    if (!isHttps(imageUrl)) {
      reject("insecure_logo");
      continue;
    }
    if (tagsOf(rawName).some((tag) => EXCLUDED_TAGS.has(tag))) {
      reject("geo_blocked");
      continue;
    }
    candidates.push({ id: makeId(name), name, image_url: imageUrl, stream_url: streamUrl });
  }

  const results = new Array(candidates.length);
  let done = 0;
  await runPool(candidates, async (candidate, i) => {
    try {
      await Promise.all([checkStream(candidate.stream_url), checkLogo(candidate.image_url)]);
      results[i] = { ok: true };
    } catch (error) {
      const reason = error instanceof CheckError ? error.reason : "error";
      results[i] = { ok: false, reason, detail: error.message };
    }
    done++;
    if (done % 25 === 0 || done === candidates.length) console.log(`checked ${done}/${candidates.length}`);
  });

  const kept = [];
  const usedIds = new Set();
  candidates.forEach((candidate, i) => {
    const result = results[i];
    if (!result.ok) {
      excluded.push({ name: candidate.name, reason: result.reason, detail: result.detail, stream_url: candidate.stream_url });
      return;
    }
    if (usedIds.has(candidate.id)) return;
    usedIds.add(candidate.id);
    kept.push(candidate);
  });

  if (kept.length < MIN_KEPT) {
    throw new Error(`Only ${kept.length} working channels found, refusing to overwrite the channel files`);
  }

  const missingTranslations = kept.filter((ch) => !translations[ch.id]).map((ch) => `${ch.id} (${ch.name})`);

  await mkdir(outDir, { recursive: true });
  for (const code of LANGUAGES) {
    const list = kept.map((ch) => ({
      id: ch.id,
      name: translations[ch.id]?.[code]?.trim() || ch.name,
      image_url: ch.image_url,
      stream_url: ch.stream_url,
    }));
    await writeFile(path.join(outDir, `${code}.json`), `${JSON.stringify(list, null, 2)}\n`);
  }

  const reasons = excluded.reduce((acc, item) => ({ ...acc, [item.reason]: (acc[item.reason] ?? 0) + 1 }), {});
  const summary = [
    `Source channels: ${entries.length}`,
    `Checked live: ${candidates.length}`,
    `Working and kept: ${kept.length}`,
    `Excluded: ${excluded.length}`,
    ...Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `  ${reason}: ${count}`),
    `Missing translations: ${missingTranslations.length}`,
    ...missingTranslations.map((item) => `  ${item}`),
  ].join("\n");

  for (const item of excluded) console.log(`⛔ ${item.reason} | ${item.name} | ${item.detail ?? ""}`);
  console.log(`\n${summary}`);

  if (process.env.REPORT_PATH) {
    await writeFile(process.env.REPORT_PATH, `${JSON.stringify({ source_date: raw.date ?? null, kept: kept.length, reasons, missing_translations: missingTranslations, excluded }, null, 2)}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Channels\n\n\`\`\`\n${summary}\n\`\`\`\n`);
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
