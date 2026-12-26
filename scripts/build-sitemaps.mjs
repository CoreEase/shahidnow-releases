import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

const [outDir = "public", restrictedPath = "assets/restricted-titles.json"] = process.argv.slice(2);

const WEBSITE = "https://www.shahidnow.site";
const SITEMAPS_URL = "https://coreease.github.io/shahidnow-releases";
const API = "https://api.themoviedb.org/3";
const EXPORTS = "https://files.tmdb.org/p/exports";

const LANGUAGES = ["ar", "en", "zh", "hi", "es", "fr", "bn", "pt", "ru", "ur"];
const DEFAULT_LANGUAGE = "ar";
const CATALOGUE_LANGUAGE = "en";

const MIN_RATING = 5;
const MIN_VOTES = 10;
const MIN_MOVIE_MINUTES = 60;
const MIN_OVERVIEW_LENGTH = 20;
const MIN_PERSON_POPULARITY = 1;
const EXCLUDED_GENRES = {
  movie: [99, 10770, 10402],
  tv: [99, 10762, 10763, 10764, 10766, 10767],
};
const EXCLUDED_LANGUAGES = new Set(["ar", "tr"]);
const EXCLUDED_COUNTRIES = new Set([
  "SA", "AE", "QA", "KW", "BH", "OM", "YE", "JO", "LB", "SY", "IQ", "EG", "LY", "TN", "DZ", "MA", "SD", "SO", "MR", "DJ", "KM", "PS", "TR",
]);

const FIRST_YEAR = 1870;
const URLS_PER_FILE = 50_000;
const MIN_PAGES = { movie: 30_000, tv: 7_000, person: 5_000 };
const REQUESTS_PER_SECOND = 40;
const CONCURRENCY = 60;
const ATTEMPTS = 6;
const TIMEOUT_MS = 20_000;
const EXPORT_DAYS = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

const token = process.env.TMDB_API_KEY?.trim();
if (!token) throw new Error("TMDB_API_KEY is missing");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let nextSlot = 0;
const takeSlot = async () => {
  const slot = Math.max(Date.now(), nextSlot);
  nextSlot = slot + 1000 / REQUESTS_PER_SECOND;
  await wait(slot - Date.now());
};

const tmdb = async (endpoint, params = {}) => {
  const url = new URL(API + endpoint);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const headers = {};
  if (token.length > 40) headers.Authorization = `Bearer ${token}`;
  else url.searchParams.set("api_key", token);

  let reason = "";
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) await wait(1000 * 2 ** attempt);
    await takeSlot();
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.ok) return await response.json();
      await response.body?.cancel();
      if (response.status === 404) return null;
      reason = `HTTP ${response.status}`;
      if (response.status === 401) break;
    } catch (error) {
      reason = error.cause?.code ?? error.name;
    }
  }
  throw new Error(`TMDB ${endpoint} failed: ${reason}`);
};

const mapPool = async (items, worker) => {
  const results = new Array(items.length);
  let index = 0;
  const next = async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, next));
  return results;
};

const isListed = (type, item) =>
  !item.adult &&
  Boolean(item.poster_path && item.backdrop_path) &&
  Boolean(item.release_date || item.first_air_date) &&
  (item.overview?.trim().length ?? 0) >= MIN_OVERVIEW_LENGTH &&
  item.vote_average >= MIN_RATING &&
  item.vote_count >= MIN_VOTES &&
  item.genre_ids?.length > 0 &&
  !item.genre_ids.some((id) => EXCLUDED_GENRES[type].includes(id)) &&
  !EXCLUDED_LANGUAGES.has(item.original_language) &&
  !item.origin_country?.some((country) => EXCLUDED_COUNTRIES.has(country));

const languagesWith = (field, translations) => {
  const translated = new Set(
    (translations ?? []).filter((item) => item.data?.[field]).map((item) => item.iso_639_1),
  );
  return LANGUAGES.filter((language) => translated.has(language));
};

const listTitles = async (type) => {
  const date = type === "movie" ? "primary_release_date" : "first_air_date";
  const discover = (year, page) =>
    tmdb(`/discover/${type}`, {
      language: CATALOGUE_LANGUAGE,
      sort_by: `${date}.asc`,
      include_adult: false,
      without_genres: EXCLUDED_GENRES[type].join(","),
      "vote_average.gte": MIN_RATING,
      "vote_count.gte": MIN_VOTES,
      ...(type === "movie" ? { "with_runtime.gte": MIN_MOVIE_MINUTES } : {}),
      [`${date}.gte`]: `${year}-01-01`,
      [`${date}.lte`]: `${year}-12-31`,
      page,
    });
  const lastYear = new Date().getUTCFullYear() + 1;
  const years = Array.from({ length: lastYear - FIRST_YEAR + 1 }, (_, index) => FIRST_YEAR + index);
  const firstPages = await mapPool(years, (year) => discover(year, 1));
  const rest = firstPages.flatMap(({ total_pages: total }, index) =>
    Array.from({ length: Math.max(total - 1, 0) }, (_, page) => [years[index], page + 2]),
  );
  const otherPages = await mapPool(rest, ([year, page]) => discover(year, page));
  const titles = [...firstPages, ...otherPages].flatMap(({ results }) => results).filter((item) => isListed(type, item));
  return [...new Set(titles.map(({ id }) => id))];
};

const titleLanguages = (type) => async (id) => {
  const data = await tmdb(`/${type}/${id}/translations`);
  return languagesWith("overview", data?.translations);
};

const personLanguages = async (id) => {
  const data = await tmdb(`/person/${id}`, {
    language: CATALOGUE_LANGUAGE,
    append_to_response: "translations,movie_credits,tv_credits",
  });
  if (!data?.profile_path || data.adult) return [];
  const works = ["movie", "tv"].some((type) => data[`${type}_credits`]?.cast?.some((item) => isListed(type, item)));
  return works ? languagesWith("biography", data.translations?.translations) : [];
};

const openExport = async () => {
  for (let day = 0; day < EXPORT_DAYS; day++) {
    const [year, month, date] = new Date(Date.now() - day * DAY_MS).toISOString().slice(0, 10).split("-");
    const response = await fetch(`${EXPORTS}/person_ids_${month}_${date}_${year}.json.gz`);
    if (response.ok) return Readable.fromWeb(response.body).pipe(createGunzip());
    await response.body?.cancel();
  }
  throw new Error("TMDB person export was not found");
};

const listPeople = async () => {
  const ids = [];
  for await (const line of createInterface({ input: await openExport() })) {
    if (!line) continue;
    const person = JSON.parse(line);
    if (!person.adult && person.popularity >= MIN_PERSON_POPULARITY) ids.push(person.id);
  }
  return ids;
};

const xml = (root, item, urls) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
    .map((url) => `<${item}><loc>${url}</loc></${item}>`)
    .join("\n")}\n</${root}>\n`;

const pageUrl = (language, type, id) =>
  `${WEBSITE}${language === DEFAULT_LANGUAGE ? "" : `/${language}`}/titles/${type}/${id}`;

const restricted = new Set(
  JSON.parse(await readFile(restrictedPath, "utf-8")).items.map(({ type, id }) => `${type}/${id}`),
);

const SECTIONS = [
  { type: "movie", list: () => listTitles("movie"), languagesOf: titleLanguages("movie") },
  { type: "tv", list: () => listTitles("tv"), languagesOf: titleLanguages("tv") },
  { type: "person", list: listPeople, languagesOf: personLanguages },
];

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const files = [];
for (const { type, list, languagesOf } of SECTIONS) {
  const ids = (await list()).filter((id) => !restricted.has(`${type}/${id}`)).sort((a, b) => a - b);
  console.log(`${type}: ${ids.length} to check`);
  const available = await mapPool(ids, languagesOf);
  const counts = {};
  for (const language of LANGUAGES) {
    const urls = ids.filter((_, index) => available[index].includes(language)).map((id) => pageUrl(language, type, id));
    counts[language] = urls.length;
    for (let start = 0; start < urls.length; start += URLS_PER_FILE) {
      const name = `${language}-${type}-${start / URLS_PER_FILE + 1}.xml`;
      await writeFile(path.join(outDir, name), xml("urlset", "url", urls.slice(start, start + URLS_PER_FILE)));
      files.push(`${SITEMAPS_URL}/${name}`);
    }
  }
  console.log(type, counts);
  if (counts[CATALOGUE_LANGUAGE] < MIN_PAGES[type]) throw new Error(`Too few ${type} pages: ${counts[CATALOGUE_LANGUAGE]}`);
}

await writeFile(path.join(outDir, "sitemap.xml"), xml("sitemapindex", "sitemap", files));
console.log(`${files.length} sitemaps written`);
