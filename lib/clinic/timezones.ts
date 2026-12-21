import { rawTimeZones, timeZonesNames, type RawTimeZone } from "@vvo/tzdb";

export interface TimezoneOption {
  /** Canonical IANA identifier to persist (e.g. "Asia/Kolkata", "UTC") */
  readonly id: string;
  /** Primary display city (e.g. "Mumbai", "London", "New York City") */
  readonly city: string;
  /** Country name (e.g. "India", "United Kingdom", "United States") */
  readonly country: string;
  /** Primary display line: "Mumbai, India" (or "UTC" for UTC) */
  readonly primaryLabel: string;
  /** Human-readable time zone name (e.g. "India Standard Time", "Eastern Time") */
  readonly displayName: string;
  /** Current offset in minutes for the reference date, or null if unavailable */
  readonly offsetMinutes: number | null;
  /** Formatted UTC offset (e.g. "UTC+05:30", "UTC-05:00", "UTC+00:00") */
  readonly offsetLabel: string;
  /** Formatted current local time in this zone (e.g. "10:00 AM") */
  readonly localTimeLabel: string;
  /** Compact label for closed selector display: "Mumbai, India · UTC+05:30" */
  readonly compactLabel: string;
  /** Known IANA aliases/identifiers sharing this zone */
  readonly aliases: readonly string[];
  /** Major cities in this zone */
  readonly mainCities: readonly string[];
  /** Abbreviations associated with this zone (e.g. "IST", "EST", "EDT") */
  readonly abbreviations: readonly string[];
  /** Canonical IANA identifier if this option preserves a saved alias */
  readonly canonicalId?: string;
  /** Precomputed normalized search index string */
  readonly searchText: string;
}

export interface BuildTimezoneOptionsParams {
  readonly date?: Date;
  readonly savedTimezone?: string | null;
  readonly supportedTimezones?: readonly string[];
}

export interface DetectedTimezoneResult {
  readonly rawTimezone: string;
  readonly suggestedTimezone: string;
}

const UTC_ALIASES: readonly string[] = [
  "UTC",
  "Etc/UTC",
  "Etc/UCT",
  "Etc/Universal",
  "Etc/Zulu",
  "UCT",
  "Universal",
  "Zulu",
  "Etc/GMT",
  "Etc/GMT+0",
  "Etc/GMT-0",
  "Etc/GMT0",
  "Etc/Greenwich",
  "GMT",
  "GMT+0",
  "GMT-0",
  "GMT0",
  "Greenwich",
];

const UTC_ALIAS_SET = new Set<string>(UTC_ALIASES);
const RAW_OFFSET_PATTERN = /^[+-]\d{1,2}(?::?\d{2})?$/;
const PREFIXED_OFFSET_PATTERN = /^(?:UTC|GMT)\s*[+-]\d{1,2}(?::?\d{2})?$/i;

const RAW_TZDB_BY_ID = new Map<string, RawTimeZone>();
const RAW_TZDB_BY_ALIAS = new Map<string, RawTimeZone>();
const KNOWN_IANA_TIMEZONES = new Set<string>(UTC_ALIASES);

for (const tz of rawTimeZones) {
  RAW_TZDB_BY_ID.set(tz.name, tz);
  KNOWN_IANA_TIMEZONES.add(tz.name);
  for (const alias of tz.group) {
    if (!RAW_TZDB_BY_ALIAS.has(alias)) {
      RAW_TZDB_BY_ALIAS.set(alias, tz);
    }
    KNOWN_IANA_TIMEZONES.add(alias);
  }
}

for (const name of timeZonesNames) {
  KNOWN_IANA_TIMEZONES.add(name);
}

const offsetFormatterCache = new Map<string, Intl.DateTimeFormat | null>();
const genericNameCache = new Map<string, string>();
const longNameFormatterCache = new Map<string, Intl.DateTimeFormat | null>();

function normalizeSearchValue(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function getOffsetFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (offsetFormatterCache.has(timeZone)) {
    return offsetFormatterCache.get(timeZone) ?? null;
  }

  let formatter: Intl.DateTimeFormat | null = null;
  try {
    if (
      typeof Intl !== "undefined" &&
      typeof Intl.DateTimeFormat === "function"
    ) {
      const candidate = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
      if (candidate.resolvedOptions().timeZone) {
        formatter = candidate;
      }
    }
  } catch {
    formatter = null;
  }

  offsetFormatterCache.set(timeZone, formatter);
  return formatter;
}

function getLongNameFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (longNameFormatterCache.has(timeZone)) {
    return longNameFormatterCache.get(timeZone) ?? null;
  }

  let formatter: Intl.DateTimeFormat | null = null;
  try {
    if (
      typeof Intl !== "undefined" &&
      typeof Intl.DateTimeFormat === "function"
    ) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "long",
      });
    }
  } catch {
    formatter = null;
  }

  longNameFormatterCache.set(timeZone, formatter);
  return formatter;
}

function extractTimeZoneNamePart(
  formatter: Intl.DateTimeFormat,
  date: Date,
): string | null {
  try {
    const parts = formatter.formatToParts(date);
    for (const part of parts) {
      if (part.type === "timeZoneName" && part.value.trim()) {
        return part.value.trim();
      }
    }
  } catch {
    return null;
  }
  return null;
}

function isGenericOffsetString(label: string): boolean {
  return /^(?:GMT|UTC)(?:[+-]\d{1,2}(?::\d{2})?)?$/i.test(label.trim());
}

/**
 * Formats an integer minute offset as "UTC+HH:MM" or "UTC-HH:MM".
 */
export function formatUtcOffset(offsetMinutes: number): string {
  const normalized = offsetMinutes === 0 ? 0 : offsetMinutes;
  const sign = normalized < 0 ? "-" : "+";
  const absolute = Math.abs(Math.round(normalized));
  const hours = String(Math.floor(absolute / 60)).padStart(2, "0");
  const minutes = String(absolute % 60).padStart(2, "0");
  return `UTC${sign}${hours}:${minutes}`;
}

function buildOffsetSearchTokens(offsetMinutes: number | null): string[] {
  if (offsetMinutes === null) {
    return [];
  }
  const normalized = offsetMinutes === 0 ? 0 : offsetMinutes;
  const sign = normalized < 0 ? "-" : "+";
  const absolute = Math.abs(Math.round(normalized));
  const hoursNum = Math.floor(absolute / 60);
  const minsNum = absolute % 60;
  const hoursPadded = String(hoursNum).padStart(2, "0");
  const minsPadded = String(minsNum).padStart(2, "0");

  const padded = `${sign}${hoursPadded}:${minsPadded}`;
  const unpadded = `${sign}${hoursNum}:${minsPadded}`;
  const tokens = [`UTC${padded}`, padded, `UTC${unpadded}`, unpadded];
  if (minsNum === 0) {
    tokens.push(`UTC${sign}${hoursNum}`, `${sign}${hoursNum}`);
  }
  return tokens;
}

function format12HourTime(hour24: number, minute: number): string {
  const normalizedHour = hour24 % 24;
  const period = normalizedHour >= 12 ? "PM" : "AM";
  const hour12 = normalizedHour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, "0")} ${period}`;
}

interface TimezoneDateMetrics {
  readonly offsetMinutes: number | null;
  readonly localTimeLabel: string;
}

function getTimezoneDateMetrics(
  timeZone: string,
  date: Date = new Date(),
): TimezoneDateMetrics {
  const trimmed = timeZone.trim();
  if (!trimmed || RAW_OFFSET_PATTERN.test(trimmed)) {
    return { offsetMinutes: null, localTimeLabel: "" };
  }

  const formatter = getOffsetFormatter(trimmed);
  if (!formatter) {
    if (trimmed === "UTC" || UTC_ALIAS_SET.has(trimmed)) {
      return {
        offsetMinutes: 0,
        localTimeLabel: format12HourTime(
          date.getUTCHours(),
          date.getUTCMinutes(),
        ),
      };
    }
    return { offsetMinutes: null, localTimeLabel: "" };
  }

  try {
    const parts = formatter.formatToParts(date);
    const values: Record<string, number> = {};
    for (const part of parts) {
      if (part.type !== "literal") {
        values[part.type] = Number(part.value);
      }
    }

    if (
      Number.isNaN(values.year) ||
      Number.isNaN(values.month) ||
      Number.isNaN(values.day) ||
      Number.isNaN(values.hour) ||
      Number.isNaN(values.minute) ||
      Number.isNaN(values.second)
    ) {
      return { offsetMinutes: null, localTimeLabel: "" };
    }

    const wallClockMs = Date.UTC(
      values.year,
      values.month - 1,
      values.day,
      values.hour % 24,
      values.minute,
      values.second,
    );
    const utcSecondsMs = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
    );

    const diffMinutes = Math.round((wallClockMs - utcSecondsMs) / 60_000);
    return {
      offsetMinutes: diffMinutes === 0 ? 0 : diffMinutes,
      localTimeLabel: format12HourTime(values.hour, values.minute),
    };
  } catch {
    if (trimmed === "UTC" || UTC_ALIAS_SET.has(trimmed)) {
      return {
        offsetMinutes: 0,
        localTimeLabel: format12HourTime(
          date.getUTCHours(),
          date.getUTCMinutes(),
        ),
      };
    }
    return { offsetMinutes: null, localTimeLabel: "" };
  }
}

/**
 * Derives the UTC offset in minutes for an IANA time zone at a specific Date.
 * Returns null if the runtime does not recognize the time zone.
 */
export function getTimezoneOffsetMinutes(
  timeZone: string,
  date: Date = new Date(),
): number | null {
  return getTimezoneDateMetrics(timeZone, date).offsetMinutes;
}

/**
 * Resolves a human-readable time zone display name using Intl when available,
 * falling back to tzdb metadata or a sensible generated label.
 */
export function getTimezoneDisplayName(
  timeZone: string,
  date: Date = new Date(),
  fallbackName?: string,
  offsetMinutes?: number | null,
): string {
  const trimmed = timeZone.trim();
  if (trimmed === "UTC" || UTC_ALIAS_SET.has(trimmed)) {
    return "Coordinated Universal Time";
  }

  const cached = genericNameCache.get(trimmed);
  if (cached) {
    return cached;
  }

  if (
    typeof Intl !== "undefined" &&
    typeof Intl.DateTimeFormat === "function"
  ) {
    try {
      const genericFormatter = new Intl.DateTimeFormat("en-US", {
        timeZone: trimmed,
        timeZoneName: "longGeneric",
      } as Intl.DateTimeFormatOptions);
      const genericPart = extractTimeZoneNamePart(genericFormatter, date);
      if (genericPart && !isGenericOffsetString(genericPart)) {
        genericNameCache.set(trimmed, genericPart);
        return genericPart;
      }
    } catch {
      // Fallback to "long" below if longGeneric is unsupported
    }

    const longFormatter = getLongNameFormatter(trimmed);
    if (longFormatter) {
      const longPart = extractTimeZoneNamePart(longFormatter, date);
      if (longPart && !isGenericOffsetString(longPart)) {
        return longPart;
      }
    }
  }

  if (fallbackName?.trim()) {
    return fallbackName.trim();
  }

  if (offsetMinutes !== undefined && offsetMinutes !== null) {
    return `Time Zone (${formatUtcOffset(offsetMinutes)})`;
  }

  return "IANA Time Zone";
}

function getSeasonalDisplayName(
  timeZone: string,
  date: Date,
  hasDst: boolean,
): string {
  if (!hasDst) {
    return "";
  }
  const formatter = getLongNameFormatter(timeZone);
  if (!formatter) {
    return "";
  }
  const part = extractTimeZoneNamePart(formatter, date);
  return part && !isGenericOffsetString(part) ? part : "";
}

function formatIdentifierCity(identifier: string): string {
  const segments = identifier.split("/");
  const last = segments[segments.length - 1] ?? identifier;
  return last.replace(/_/g, " ").trim();
}

function buildSearchText(fields: {
  id: string;
  primaryLabel: string;
  city: string;
  country: string;
  displayName: string;
  seasonalName?: string;
  offsetMinutes: number | null;
  aliases: readonly string[];
  mainCities: readonly string[];
  abbreviations: readonly string[];
}): string {
  const offsetTokens = buildOffsetSearchTokens(fields.offsetMinutes);
  const parts = [
    fields.id,
    fields.id.replace(/_/g, " "),
    fields.primaryLabel,
    fields.city,
    fields.country,
    fields.displayName,
    fields.seasonalName ?? "",
    ...offsetTokens,
    ...fields.aliases,
    ...fields.aliases.map((alias) => alias.replace(/_/g, " ")),
    ...fields.mainCities,
    ...fields.abbreviations,
  ];
  return normalizeSearchValue(parts.filter(Boolean).join(" "));
}

/**
 * Safely returns Intl.supportedValuesOf("timeZone") without crashing when unavailable.
 */
export function getSupportedIntlTimezones(): string[] {
  try {
    if (
      typeof Intl !== "undefined" &&
      typeof Intl.supportedValuesOf === "function"
    ) {
      const values = Intl.supportedValuesOf("timeZone");
      if (Array.isArray(values)) {
        return values;
      }
    }
  } catch {
    // Ignore when Intl.supportedValuesOf is unsupported or throws
  }
  return [];
}

/**
 * Validates whether a string is a recognized IANA time zone identifier or alias.
 * Rejects raw offset strings such as "+05:30" or "UTC+05:30".
 */
export function isValidIanaTimezone(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  if (
    RAW_OFFSET_PATTERN.test(trimmed) ||
    (PREFIXED_OFFSET_PATTERN.test(trimmed) &&
      !KNOWN_IANA_TIMEZONES.has(trimmed))
  ) {
    return false;
  }

  if (KNOWN_IANA_TIMEZONES.has(trimmed)) {
    return true;
  }

  const supported = getSupportedIntlTimezones();
  if (supported.includes(trimmed)) {
    return true;
  }

  try {
    if (
      typeof Intl !== "undefined" &&
      typeof Intl.DateTimeFormat === "function"
    ) {
      new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

/**
 * Resolves an IANA alias (such as "Asia/Calcutta" or "Etc/UTC") to its canonical
 * primary IANA identifier when known, or returns the original trimmed value.
 */
export function resolveCanonicalTimezoneId(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (!trimmed) {
    return "UTC";
  }
  if (UTC_ALIAS_SET.has(trimmed)) {
    return "UTC";
  }
  const tzdbEntry = RAW_TZDB_BY_ALIAS.get(trimmed);
  return tzdbEntry ? tzdbEntry.name : trimmed;
}

/**
 * Returns the complete deduplicated list of canonical IANA time zone identifiers.
 */
export function getAllCanonicalTimezones(
  supportedTimezones?: readonly string[],
): string[] {
  const result = new Set<string>(["UTC"]);
  for (const tz of rawTimeZones) {
    result.add(tz.name);
  }
  const intlList = supportedTimezones ?? getSupportedIntlTimezones();
  for (const tz of intlList) {
    if (!UTC_ALIAS_SET.has(tz) && !RAW_TZDB_BY_ALIAS.has(tz)) {
      result.add(tz);
    }
  }
  return Array.from(result);
}

function buildUtcOption(date: Date): TimezoneOption {
  const metrics = getTimezoneDateMetrics("UTC", date);
  const offsetMinutes = metrics.offsetMinutes ?? 0;
  const offsetLabel = formatUtcOffset(offsetMinutes);
  const localTimeLabel =
    metrics.localTimeLabel ||
    format12HourTime(date.getUTCHours(), date.getUTCMinutes());
  const primaryLabel = "UTC";
  const displayName = "Coordinated Universal Time";
  const abbreviations = ["UTC", "GMT"];

  return {
    id: "UTC",
    city: "UTC",
    country: "",
    primaryLabel,
    displayName,
    offsetMinutes,
    offsetLabel,
    localTimeLabel,
    compactLabel: `${primaryLabel} · ${offsetLabel}`,
    aliases: UTC_ALIASES,
    mainCities: ["UTC", "Coordinated Universal Time"],
    abbreviations,
    searchText: buildSearchText({
      id: "UTC",
      primaryLabel,
      city: "UTC",
      country: "",
      displayName,
      offsetMinutes,
      aliases: UTC_ALIASES,
      mainCities: ["UTC", "Coordinated Universal Time"],
      abbreviations,
    }),
  };
}

function buildOptionFromTzdb(rawTz: RawTimeZone, date: Date): TimezoneOption {
  const city = (rawTz.mainCities[0] || formatIdentifierCity(rawTz.name)).trim();
  const country = rawTz.countryName.trim();
  const primaryLabel = country ? `${city}, ${country}` : city;

  const metrics = getTimezoneDateMetrics(rawTz.name, date);
  const offsetMinutes = metrics.offsetMinutes ?? rawTz.rawOffsetInMinutes;
  const offsetLabel = formatUtcOffset(offsetMinutes);
  const displayName = getTimezoneDisplayName(
    rawTz.name,
    date,
    rawTz.alternativeName,
    offsetMinutes,
  );
  const seasonalName = getSeasonalDisplayName(
    rawTz.name,
    date,
    Boolean(rawTz.dstAbbreviation),
  );
  const abbreviations = rawTz.dstAbbreviation
    ? [rawTz.abbreviation, rawTz.dstAbbreviation]
    : [rawTz.abbreviation];

  return {
    id: rawTz.name,
    city,
    country,
    primaryLabel,
    displayName,
    offsetMinutes,
    offsetLabel,
    localTimeLabel: metrics.localTimeLabel,
    compactLabel: `${primaryLabel} · ${offsetLabel}`,
    aliases: rawTz.group,
    mainCities: rawTz.mainCities,
    abbreviations,
    searchText: buildSearchText({
      id: rawTz.name,
      primaryLabel,
      city,
      country,
      displayName,
      seasonalName,
      offsetMinutes,
      aliases: rawTz.group,
      mainCities: rawTz.mainCities,
      abbreviations,
    }),
  };
}

/**
 * Builds a TimezoneOption for an arbitrary identifier (e.g., saved alias,
 * runtime-only zone, or legacy value missing from the standard list).
 */
export function buildFallbackTimezoneOption(
  identifier: string,
  date: Date = new Date(),
): TimezoneOption {
  const trimmed = identifier.trim() || "UTC";

  if (trimmed === "UTC") {
    return buildUtcOption(date);
  }

  if (UTC_ALIAS_SET.has(trimmed)) {
    const metrics = getTimezoneDateMetrics(trimmed, date);
    const offsetMinutes = metrics.offsetMinutes ?? 0;
    const offsetLabel = formatUtcOffset(offsetMinutes);
    const localTimeLabel =
      metrics.localTimeLabel ||
      format12HourTime(date.getUTCHours(), date.getUTCMinutes());
    const primaryLabel = trimmed;
    const displayName = "Coordinated Universal Time";
    return {
      id: trimmed,
      city: trimmed,
      country: "",
      primaryLabel,
      displayName,
      offsetMinutes,
      offsetLabel,
      localTimeLabel,
      compactLabel: `${primaryLabel} · ${offsetLabel}`,
      aliases: [trimmed, ...UTC_ALIASES],
      mainCities: [trimmed],
      abbreviations: ["UTC", "GMT"],
      canonicalId: "UTC",
      searchText: buildSearchText({
        id: trimmed,
        primaryLabel,
        city: trimmed,
        country: "",
        displayName,
        offsetMinutes,
        aliases: [trimmed, ...UTC_ALIASES],
        mainCities: [trimmed],
        abbreviations: ["UTC", "GMT"],
      }),
    };
  }

  const parentTzdb = RAW_TZDB_BY_ALIAS.get(trimmed);
  if (parentTzdb) {
    const hasSlashCity = trimmed.includes("/");
    const city = hasSlashCity
      ? formatIdentifierCity(trimmed)
      : (parentTzdb.mainCities[0] || trimmed).trim();
    const country = parentTzdb.countryName.trim();
    const primaryLabel = country ? `${city}, ${country}` : city;
    const metrics = getTimezoneDateMetrics(trimmed, date);
    const offsetMinutes =
      metrics.offsetMinutes ?? parentTzdb.rawOffsetInMinutes;
    const offsetLabel = formatUtcOffset(offsetMinutes);
    const displayName = getTimezoneDisplayName(
      trimmed,
      date,
      parentTzdb.alternativeName,
      offsetMinutes,
    );
    const seasonalName = getSeasonalDisplayName(
      trimmed,
      date,
      Boolean(parentTzdb.dstAbbreviation),
    );
    const abbreviations = parentTzdb.dstAbbreviation
      ? [parentTzdb.abbreviation, parentTzdb.dstAbbreviation]
      : [parentTzdb.abbreviation];

    return {
      id: trimmed,
      city,
      country,
      primaryLabel,
      displayName,
      offsetMinutes,
      offsetLabel,
      localTimeLabel: metrics.localTimeLabel,
      compactLabel: `${primaryLabel} · ${offsetLabel}`,
      aliases: parentTzdb.group,
      mainCities: [city, ...parentTzdb.mainCities],
      abbreviations,
      canonicalId: parentTzdb.name !== trimmed ? parentTzdb.name : undefined,
      searchText: buildSearchText({
        id: trimmed,
        primaryLabel,
        city,
        country,
        displayName,
        seasonalName,
        offsetMinutes,
        aliases: parentTzdb.group,
        mainCities: [city, ...parentTzdb.mainCities],
        abbreviations,
      }),
    };
  }

  const city = formatIdentifierCity(trimmed);
  const metrics = getTimezoneDateMetrics(trimmed, date);
  const offsetMinutes = metrics.offsetMinutes;
  const offsetLabel =
    offsetMinutes !== null
      ? formatUtcOffset(offsetMinutes)
      : "Offset unavailable";
  const displayName = getTimezoneDisplayName(
    trimmed,
    date,
    offsetMinutes === null ? "Saved Time Zone" : undefined,
    offsetMinutes,
  );
  const compactLabel =
    offsetMinutes !== null ? `${city} · ${offsetLabel}` : city;

  return {
    id: trimmed,
    city,
    country: "",
    primaryLabel: city,
    displayName,
    offsetMinutes,
    offsetLabel,
    localTimeLabel: metrics.localTimeLabel,
    compactLabel,
    aliases: [trimmed],
    mainCities: [city],
    abbreviations: [],
    searchText: buildSearchText({
      id: trimmed,
      primaryLabel: city,
      city,
      country: "",
      displayName,
      offsetMinutes,
      aliases: [trimmed],
      mainCities: [city],
      abbreviations: [],
    }),
  };
}

/**
 * Generates the comprehensive, deduplicated list of selectable timezone options
 * with dynamic offsets computed for `date`.
 */
export function buildTimezoneOptions(
  params: BuildTimezoneOptionsParams = {},
): TimezoneOption[] {
  const { date = new Date(), savedTimezone, supportedTimezones } = params;

  const utcOption = buildUtcOption(date);
  const seenIds = new Set<string>(["UTC"]);
  const regionalOptions: TimezoneOption[] = [];

  for (const rawTz of rawTimeZones) {
    if (!seenIds.has(rawTz.name)) {
      seenIds.add(rawTz.name);
      regionalOptions.push(buildOptionFromTzdb(rawTz, date));
    }
  }

  const intlList = supportedTimezones ?? getSupportedIntlTimezones();
  for (const intlZone of intlList) {
    if (
      !seenIds.has(intlZone) &&
      !UTC_ALIAS_SET.has(intlZone) &&
      !RAW_TZDB_BY_ALIAS.has(intlZone)
    ) {
      seenIds.add(intlZone);
      regionalOptions.push(buildFallbackTimezoneOption(intlZone, date));
    }
  }

  regionalOptions.sort((a, b) => {
    const aOffset = a.offsetMinutes ?? Number.MAX_SAFE_INTEGER;
    const bOffset = b.offsetMinutes ?? Number.MAX_SAFE_INTEGER;
    if (aOffset !== bOffset) {
      return aOffset - bOffset;
    }
    return a.primaryLabel.localeCompare(b.primaryLabel, "en");
  });

  const options: TimezoneOption[] = [utcOption];
  const trimmedSaved = savedTimezone?.trim();
  if (trimmedSaved && !seenIds.has(trimmedSaved)) {
    seenIds.add(trimmedSaved);
    options.push(buildFallbackTimezoneOption(trimmedSaved, date));
  }

  options.push(...regionalOptions);
  return options;
}

/**
 * Resolves the TimezoneOption matching `timezoneId`, falling back safely if missing.
 */
export function resolveTimezoneOption(
  options: readonly TimezoneOption[],
  timezoneId: string | null | undefined,
  date: Date = new Date(),
): TimezoneOption {
  const target = timezoneId?.trim() || "UTC";
  const exact = options.find((opt) => opt.id === target);
  if (exact) {
    return exact;
  }
  return buildFallbackTimezoneOption(target, date);
}

/**
 * Matches a TimezoneOption against a user search query by city, country,
 * human-readable time zone name, IANA identifier, alias, or UTC offset.
 */
export function matchesTimezoneQuery(
  option: TimezoneOption,
  query: string,
): boolean {
  const normalized = normalizeSearchValue(query)
    .replace(/\butc\s+([+-])/g, "utc$1")
    .replace(/\s+/g, " ");
  if (!normalized) {
    return true;
  }

  const tokens = normalized.split(" ").filter(Boolean);
  return tokens.every((token) => option.searchText.includes(token));
}

/**
 * Filters a list of TimezoneOptions using `matchesTimezoneQuery`.
 */
export function filterTimezones(
  options: readonly TimezoneOption[],
  query: string,
): TimezoneOption[] {
  return options.filter((option) => matchesTimezoneQuery(option, query));
}

/**
 * Detects the browser's current IANA time zone safely, without throwing in
 * constrained environments.
 */
export function detectBrowserTimezone(): DetectedTimezoneResult | null {
  try {
    if (
      typeof Intl === "undefined" ||
      typeof Intl.DateTimeFormat !== "function"
    ) {
      return null;
    }
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!resolved || !isValidIanaTimezone(resolved)) {
      return null;
    }
    return {
      rawTimezone: resolved,
      suggestedTimezone: resolveCanonicalTimezoneId(resolved),
    };
  } catch {
    return null;
  }
}
