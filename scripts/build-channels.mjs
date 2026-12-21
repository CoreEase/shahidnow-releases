import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

const [sourcesDir = "sources", translationsPath = "data/channel-translations.json", outDir = "assets/channels", missingPath = "data/missing-translations.json"] =
  process.argv.slice(2);

const LANGUAGES = ["en", "zh", "hi", "es", "ar", "fr", "bn", "pt", "ru", "ur"];
const OWNERSHIP_ORDER = ["ar", "zh", "hi", "es", "fr", "bn", "pt", "ru", "ur", "en"];

const SOURCES = {
  ar: [{ folder: "Arabic" }, { folder: "Egypt" }, { folder: "Bahrain" }],
  en: [{ folder: "USA" }, { folder: "UK" }, { folder: "Canada" }],
  zh: [{ folder: "China", skipSources: ["tv.m3u"], skipGroups: ["春晚频道", "点播电影", "失效地址"] }],
  hi: [{ folder: "India" }],
  es: [
    { folder: "Spain", onlySources: ["es.m3u"] },
    { folder: "Mexico" },
    { folder: "Peru" },
    { folder: "Venezuela", skipGroups: ["Extra Channels - World;News"] },
  ],
  fr: [{ folder: "France" }],
  bn: [{ folder: "Bangladesh", onlySources: ["bd.m3u", "playlist.m3u"], onlyGroupsFor: { "playlist.m3u": ["Bangla", "Bangla News", "Indian Bangla"] } }],
  pt: [{ folder: "Portugal", onlySources: ["pt.m3u", "M3UPT.m3u"], onlyGroupsFor: { "M3UPT.m3u": ["TV"] } }, { folder: "Brazil", onlySources: ["br.m3u"] }],
  ru: [{ folder: "Russia", skipGroups: ["Архив", "Time+ (архив)"] }],
  ur: [{ folder: "Pakistan" }, { folder: "Bangladesh", onlySources: ["playlist.m3u"], onlyGroupsFor: { "playlist.m3u": ["Pakistan"] } }],
};

const CHRISTIAN_PATTERNS = [
  /christ/i,
  /cristian|cristã|cristão|\bcristo\b/i,
  /\bjes[uú]s\b|\byesu\b/i,
  /church|igreja|iglesia|église|eglise|cirkev|tserkov/i,
  /gospel|evangel|evang[eé]lic|evangile/i,
  /\bbibl/i,
  /cat[oó]lic|catholic/i,
  /\bcopt/i,
  /orthodox|православ|(^|[^а-яё])(спас|союз)([^а-яё]|$)|радость моя|три ангела|^надежда$|^тбн$/i,
  /\bgod('?s)?\s?(tv|stands|learning|channel)\b/i,
  /\bdaystar\b|\btbn\b|\b3abn\b|\bewtn\b|hillsong|hope channel|\bsat[\s-]?7\b|\bme sat\b|\bcbn\b|\bnrbtv\b|\bsbn tv\b/i,
  /noursat|\bnour\s(al|el)\b|nour mariam|t[ée]l[ée]\s?lumi[eè]re|aghapy|alkarma|al\s?karma|almagd|al-?fady|alkalema|al\s?kalema|logos tv|miracle (channel|tv)|loveworld|abnsat|\b3\.16\b|koogi/i,
  /can[cç][aã]o nova|rede vida|aparecida|rede s[ée]culo 21|boas novas|novo tempo|pai eterno|evangelizar|maria\s?vision|\besne\b|\benlace\b|\bkto\b|radio maria|telepace|padre (pio|cicero)|terceiro anjo|\bgideoes\b/i,
  /shalom|goodness tv|powervision|\bsalt\s?\+\s?light|\bfaith (tv|uk|world)|\bmercy tv|\bcornerstone|\bholy spirit|\bvatican|\bpope\b|\bhosanna\b|\bharvest (tv|usa)|\bsalvation tv|\bsalvacion tv|\bgrace (tv|network)\b|\bangel tv\b/i,
  /\bdios\b|\bbethel\b|\bel shaddai\b|\bmaranatha\b|\bpentecost|\bbaptist|\bmethodist|\badventist|\blutheran|\bpresbyter/i,
  /\b(abnsat|abn (afghanistan|africa|china|urdu|bible|tv india))\b|^(llbn|tv man[aá]|man[aá] |kuriakos|tln |hope channel|sumtv|uncion tv|radio tele (puissance|sentinel|wisdom|evangile))/i,
];

const CHRISTIAN_NAMES = new Set(
  [
    "Aliento Vision", "Amazing Facts TV", "Better Life TV", "Canal de la Fe", "CTN", "Dare To Dream Network", "Dr. Gene Scott",
    "Genesis Science Network", "GoodLife 45", "Greater Love TV", "It Is Written TV", "It's Supernatural! Network", "Joel Osteen Network",
    "KVTN-DT 25.1", "LifevisionTV", "MaEzer Semay TV", "Ministerio La Voz De Un Remanente TV", "Mission TV", "OCN TV", "Payame Aramesh TV",
    "Potta-Divine TV USA", "PTL TV Network", "RadiantTV", "Rahe Nejat TV", "Real Life Network", "The Now Network",
    "The Point Televsion Network", "The Word Network", "theDove TV", "Vida Mejor TV", "WLMB", "Spirit TV", "Revelation TV",
    "Amazing Discoveries TV", "Quo Vadis TV", "Aaseervatham TV", "ABN TV India", "Aradana TV", "Arputhar Yesu TV", "Awakening TV",
    "Channel Divya", "Channel WIN", "Divyavani TV", "FGN Channel", "GoodNews TV", "Madha TV", "Mahimai TV", "Nambikkai TV",
    "Nireekshana TV", "Shubhsandesh TV", "Trece", "Caritas TV", "El Camino TV", "JN 19", "KSCE-DT1", "KSCE-DT2", "KSCE-DT3",
    "Majestad TV", "RadioMensaje TV", "Restaurando Vidas Internacional", "Teve Vida Network", "WELU-DT1", "Alcance TV", "Monte Maria",
    "Radio y Television Crisol de la Alegria", "LGD TV", "LGD Television", "Reforma TV", "Proclamacion TV", "ADB TV", "TV Maanaim",
    "Despertar TV", "Fonte TV", "Plenitude TV", "RIT TV", "TV Universal", "Муз союз", "Isaac TV", "Joshua TV", "Paighan TV",
  ].map((name) => name.toLowerCase()),
);

const NOT_CHRISTIAN = new Set(["telemundo corpus christi", "adult swim black jesus"]);

const BLOCKED_STATUSES = new Set([401, 403, 407, 451]);
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS ?? 12000);
const CONCURRENCY = Number(process.env.CHECK_CONCURRENCY ?? 48);
const MIN_KEPT = Number(process.env.MIN_KEPT ?? 50);
const MAX_TRIES_PER_CHANNEL = 3;
const SKIP_CHECK = process.env.SKIP_CHECK === "1";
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

const CYRILLIC = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o",
  п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu",
  я: "ya", і: "i", ї: "yi", є: "ye", ў: "u",
};

const QUALITY_TOKENS = /\b(hd|fhd|uhd|sd|hq|4k|8k|1080p|720p|480p|360p)\b/gi;

const cleanName = (raw) => {
  let name = raw.includes('",') ? raw.slice(raw.lastIndexOf('",') + 2) : raw;
  name = name
    .replace(/\(.*?\)/g, " ")
    .replace(/\[.*?\]/g, " ")
    .replace(/\{.*?\}/g, " ")
    .replace(/[\u02B0-\u02FF\u1D2C-\u1D6A\u2070-\u209F\u207A-\u207C]/g, "")
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/gu, "");
  if (name.includes("|")) {
    const parts = name
      .split("|")
      .map((part) => part.trim())
      .filter((part) => part && !/^\d+(\.\d+)?$/.test(part) && !/^[A-Z]{2}$/.test(part));
    name = parts[0] ?? "";
  }
  return name.replace(/\s+/g, " ").replace(/^[\s\-–|:.]+|[\s\-–|:]+$/g, "").trim();
};

const tagsOf = (raw) => [...raw.matchAll(/\[(.*?)\]/g)].map((m) => m[1].trim().toLowerCase().replace(/\s+/g, "-"));

const resolutionOf = (raw) => {
  const match = raw.match(/\((\d{3,4})[pi]\)/);
  return match ? Number(match[1]) : 0;
};

const transliterate = (text) => [...text.toLowerCase()].map((ch) => CYRILLIC[ch] ?? ch).join("");

const slug = (name) =>
  transliterate(name)
    .replace(/\+/g, " plus ")
    .replace(/&/g, " and ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

const hash = (text) => createHash("sha1").update(text).digest("hex").slice(0, 10);

const makeId = (name, language) => {
  const base = slug(name);
  if (base && /[a-z]/.test(base) && base.length >= 2) return base;
  return `${language}-${hash(name.toLowerCase())}`;
};

const dedupeKey = (name) =>
  transliterate(name)
    .replace(QUALITY_TOKENS, " ")
    .replace(/\b(tv|channel|канал)\s*$/i, " ")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim() || name.toLowerCase();

const isHttps = (url) => typeof url === "string" && url.startsWith("https://");

const isChristian = (name, rawName) =>
  !NOT_CHRISTIAN.has(name.toLowerCase()) &&
  (CHRISTIAN_NAMES.has(name.toLowerCase()) || CHRISTIAN_PATTERNS.some((pattern) => pattern.test(name) || pattern.test(rawName)));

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

const sourceFile = (url) => (url ?? "").split("/").pop();

const loadEntries = async () => {
  const entries = [];
  for (const language of OWNERSHIP_ORDER) {
    for (const rule of SOURCES[language]) {
      const raw = JSON.parse(await readFile(path.join(sourcesDir, `${rule.folder}.json`), "utf-8"));
      for (const [category, list] of Object.entries(raw.channels ?? {})) {
        for (const ch of list ?? []) {
          const file = sourceFile(ch.source);
          const group = ch.group ?? category;
          if (rule.onlySources && !rule.onlySources.includes(file)) continue;
          if (rule.skipSources?.includes(file)) continue;
          if (rule.skipGroups?.includes(group)) continue;
          if (rule.onlyGroupsFor?.[file] && !rule.onlyGroupsFor[file].includes(group)) continue;
          entries.push({ ...ch, group, language, folder: rule.folder });
        }
      }
    }
  }
  return entries;
};

const PLACEHOLDER_LOGOS = [/\/BugsfreeLogo\//i, /default[-_]?logo/i, /no[-_]?logo/i, /placeholder/i];

const prepare = (entries, excluded) => {
  const prepared = [];
  for (const ch of entries) {
    const rawName = ch.name ?? "";
    const name = cleanName(rawName);
    const streamUrl = (ch.url ?? "").trim();
    const imageUrl = (ch.logo ?? "").trim();
    const reject = (reason) => excluded.push({ name: name || rawName, language: ch.language, reason, stream_url: streamUrl });
    if (!streamUrl) continue;
    if (!name) reject("no_name");
    else if (!isHttps(streamUrl)) reject("insecure_stream");
    else if (!imageUrl || PLACEHOLDER_LOGOS.some((pattern) => pattern.test(imageUrl))) reject("logo_missing");
    else if (!isHttps(imageUrl)) reject("insecure_logo");
    else if (tagsOf(rawName).includes("geo-blocked")) reject("geo_blocked");
    else if (isChristian(name, rawName)) reject("christian");
    else prepared.push({ rawName, name, key: dedupeKey(name), streamUrl, imageUrl, language: ch.language });
  }
  return prepared;
};

const buildGroups = (entries, excluded) => {
  const prepared = prepare(entries, excluded);

  const namesByStream = new Map();
  for (const item of prepared) {
    if (!namesByStream.has(item.streamUrl)) namesByStream.set(item.streamUrl, new Set());
    namesByStream.get(item.streamUrl).add(item.key);
  }

  const seenStreams = new Set();
  const byKey = new Map();
  const groups = [];
  const usedIds = new Set();

  for (const item of prepared) {
    if (namesByStream.get(item.streamUrl).size > 1) {
      excluded.push({ name: item.name, language: item.language, reason: "duplicate_stream", stream_url: item.streamUrl });
      continue;
    }
    if (seenStreams.has(item.streamUrl)) continue;
    seenStreams.add(item.streamUrl);
    const candidates = byKey.get(item.key) ?? [];
    let group = candidates.find((g) => g.language === item.language || g.logos.has(item.imageUrl));
    if (!group) {
      const base = makeId(item.name, item.language);
      let id = usedIds.has(base) ? `${base}-${item.language}` : base;
      let n = 2;
      while (usedIds.has(id)) id = `${base}-${item.language}-${n++}`;
      usedIds.add(id);
      group = { id, name: item.name, language: item.language, logos: new Set(), members: [] };
      candidates.push(group);
      byKey.set(item.key, candidates);
      groups.push(group);
    }
    group.logos.add(item.imageUrl);
    group.members.push({
      image_url: item.imageUrl,
      stream_url: item.streamUrl,
      rank: resolutionOf(item.rawName) - (tagsOf(item.rawName).includes("not-24/7") ? 10000 : 0),
      order: group.members.length,
    });
  }

  const groupsByLogo = new Map();
  for (const group of groups) {
    for (const logo of group.logos) {
      if (!groupsByLogo.has(logo)) groupsByLogo.set(logo, new Set());
      groupsByLogo.get(logo).add(group.id);
    }
  }

  const unique = [];
  for (const group of groups) {
    group.members = group.members.filter((member) => groupsByLogo.get(member.image_url).size === 1);
    if (group.members.length === 0) {
      excluded.push({ name: group.name, language: group.language, reason: "duplicate_logo" });
      continue;
    }
    group.members.sort((a, b) => b.rank - a.rank || a.order - b.order);
    unique.push(group);
  }
  return unique;
};

const main = async () => {
  const translations = JSON.parse(await readFile(translationsPath, "utf-8").catch(() => "{}"));
  const entries = await loadEntries();
  const excluded = [];
  const groups = buildGroups(entries, excluded);
  const duplicates = entries.length - excluded.length - groups.length;

  let done = 0;
  await runPool(groups, async (group) => {
    const tries = group.members.slice(0, MAX_TRIES_PER_CHANNEL);
    for (const member of tries) {
      try {
        if (!SKIP_CHECK) await Promise.all([checkStream(member.stream_url), checkLogo(member.image_url)]);
        group.working = member;
        break;
      } catch (error) {
        group.failure = { reason: error instanceof CheckError ? error.reason : "error", detail: error.message, stream_url: member.stream_url };
      }
    }
    done++;
    if (done % 100 === 0 || done === groups.length) console.log(`checked ${done}/${groups.length}`);
  });

  const kept = groups.filter((group) => group.working);
  for (const group of groups) {
    if (!group.working) excluded.push({ name: group.name, language: group.language, ...group.failure });
  }

  if (kept.length < MIN_KEPT) {
    throw new Error(`Only ${kept.length} working channels found, refusing to overwrite the channel files`);
  }

  const missing = kept.filter((group) => !translations[group.id]).map((group) => ({ id: group.id, language: group.language, name: group.name }));

  await mkdir(outDir, { recursive: true });
  for (const code of LANGUAGES) {
    const rank = (language) => (language === code ? -1 : LANGUAGES.indexOf(language));
    const list = [...kept]
      .sort((a, b) => rank(a.language) - rank(b.language))
      .map((group) => ({
        id: group.id,
        name: translations[group.id]?.[code]?.trim() || group.name,
        language: group.language,
        image_url: group.working.image_url,
        stream_url: group.working.stream_url,
      }));
    await writeFile(path.join(outDir, `${code}.json`), `${JSON.stringify(list, null, 2)}\n`);
  }
  await mkdir(path.dirname(missingPath), { recursive: true });
  await writeFile(missingPath, `${JSON.stringify(missing, null, 2)}\n`);

  const reasons = excluded.reduce((acc, item) => ({ ...acc, [item.reason]: (acc[item.reason] ?? 0) + 1 }), {});
  const perLanguage = LANGUAGES.map((code) => `${code}: ${kept.filter((group) => group.language === code).length}`).join(", ");
  const summary = [
    `Source entries: ${entries.length}`,
    `Duplicates merged: ${duplicates}`,
    `Unique channels checked: ${groups.length}`,
    `Working and kept: ${kept.length} (${perLanguage})`,
    `Excluded: ${excluded.length}`,
    ...Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .map(([reason, count]) => `  ${reason}: ${count}`),
    `Missing translations: ${missing.length}`,
  ].join("\n");

  for (const item of excluded) console.log(`⛔ ${item.reason} | ${item.language} | ${item.name} | ${item.detail ?? ""}`);
  console.log(`\n${summary}`);

  if (process.env.REPORT_PATH) {
    await writeFile(process.env.REPORT_PATH, `${JSON.stringify({ kept: kept.length, reasons, excluded }, null, 2)}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Channels\n\n\`\`\`\n${summary}\n\`\`\`\n`);
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
