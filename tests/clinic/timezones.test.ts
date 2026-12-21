import assert from "node:assert/strict";
import {
  buildTimezoneOptions,
  detectBrowserTimezone,
  filterTimezones,
  formatUtcOffset,
  getAllCanonicalTimezones,
  getTimezoneDisplayName,
  getTimezoneOffsetMinutes,
  isValidIanaTimezone,
  matchesTimezoneQuery,
  resolveCanonicalTimezoneId,
  resolveTimezoneOption,
} from "@/lib/clinic/timezones";
import {
  IANA_TIMEZONES,
  updateClinicProfileSchema,
} from "@/lib/validations/clinic";

const WINTER_DATE = new Date("2026-01-15T12:00:00Z");
const SUMMER_DATE = new Date("2026-07-15T12:00:00Z");

export async function runClinicTimezoneUnitTests() {
  console.log("▶ Running Clinic Timezone Data & Validation Tests...");

  // 1. Comprehensive list & UTC inclusion without duplicates
  assert.ok(IANA_TIMEZONES.includes("UTC"), "IANA_TIMEZONES must include UTC");
  assert.ok(
    IANA_TIMEZONES.includes("Asia/Kolkata"),
    "IANA_TIMEZONES must include Asia/Kolkata",
  );
  assert.ok(
    IANA_TIMEZONES.includes("America/New_York"),
    "IANA_TIMEZONES must include America/New_York",
  );
  assert.ok(
    IANA_TIMEZONES.includes("Europe/London"),
    "IANA_TIMEZONES must include Europe/London",
  );
  assert.ok(
    IANA_TIMEZONES.includes("Australia/Sydney"),
    "IANA_TIMEZONES must include Australia/Sydney",
  );
  assert.ok(
    IANA_TIMEZONES.includes("Pacific/Auckland"),
    "IANA_TIMEZONES must include Pacific/Auckland",
  );
  assert.equal(
    new Set(IANA_TIMEZONES).size,
    IANA_TIMEZONES.length,
    "IANA_TIMEZONES must not contain duplicates",
  );
  assert.ok(
    IANA_TIMEZONES.length > 250,
    `Expected comprehensive global timezone list, got ${IANA_TIMEZONES.length}`,
  );

  // 2. UTC display and offset formatting
  const winterOptions = buildTimezoneOptions({ date: WINTER_DATE });
  const utcOption = resolveTimezoneOption(winterOptions, "UTC", WINTER_DATE);
  assert.equal(utcOption.id, "UTC");
  assert.equal(utcOption.offsetMinutes, 0);
  assert.equal(utcOption.offsetLabel, "UTC+00:00");
  assert.equal(utcOption.localTimeLabel, "12:00 PM");
  assert.equal(utcOption.compactLabel, "UTC · UTC+00:00");
  assert.equal(utcOption.displayName, "Coordinated Universal Time");

  // 3. Asia/Kolkata display & offset
  const kolkataOption = resolveTimezoneOption(
    winterOptions,
    "Asia/Kolkata",
    WINTER_DATE,
  );
  assert.equal(kolkataOption.id, "Asia/Kolkata");
  assert.equal(kolkataOption.primaryLabel, "Mumbai, India");
  assert.equal(kolkataOption.displayName, "India Standard Time");
  assert.equal(kolkataOption.offsetMinutes, 330);
  assert.equal(kolkataOption.offsetLabel, "UTC+05:30");
  assert.equal(kolkataOption.localTimeLabel, "5:30 PM");
  assert.equal(kolkataOption.compactLabel, "Mumbai, India · UTC+05:30");

  // 4. Searching by city, country, identifier, timezone name, and UTC offset
  const byCityMumbai = filterTimezones(winterOptions, "Mumbai");
  assert.ok(
    byCityMumbai.some((o) => o.id === "Asia/Kolkata"),
    "Should find Asia/Kolkata by city Mumbai",
  );

  const byCityKolkata = filterTimezones(winterOptions, "kolkata");
  assert.ok(
    byCityKolkata.some((o) => o.id === "Asia/Kolkata"),
    "Should find Asia/Kolkata by identifier city kolkata",
  );

  const byCityNewYork = filterTimezones(winterOptions, "  New   York  ");
  assert.ok(
    byCityNewYork.some((o) => o.id === "America/New_York"),
    "Should find America/New_York with extra whitespace",
  );

  const byCountry = filterTimezones(winterOptions, "United States");
  assert.ok(
    byCountry.some((o) => o.id === "America/New_York") &&
      byCountry.some((o) => o.id === "America/Los_Angeles"),
    "Should find distinct US time zones when searching United States",
  );

  const byDisplayName = filterTimezones(winterOptions, "eastern time");
  assert.ok(
    byDisplayName.some((o) => o.id === "America/New_York"),
    "Should find America/New_York by Eastern Time",
  );

  const byIdentifier = filterTimezones(winterOptions, "Asia/Kolkata");
  assert.equal(byIdentifier[0]?.id, "Asia/Kolkata");

  const byOffsetPositive = filterTimezones(winterOptions, "UTC+05:30");
  assert.ok(
    byOffsetPositive.some((o) => o.id === "Asia/Kolkata"),
    "Should match UTC+05:30",
  );

  const byOffsetNegative = filterTimezones(winterOptions, "UTC-05:00");
  assert.ok(
    byOffsetNegative.some((o) => o.id === "America/New_York"),
    "Should match UTC-05:00 in winter",
  );

  const byOffsetSpaced = filterTimezones(winterOptions, "utc +05:30");
  assert.ok(
    byOffsetSpaced.some((o) => o.id === "Asia/Kolkata"),
    "Should tolerate space between UTC and +05:30",
  );

  // 5. Searching for zones with DST (seasonal names and shifted offsets)
  const summerOptions = buildTimezoneOptions({ date: SUMMER_DATE });
  const dstBySummerName = filterTimezones(summerOptions, "British Summer Time");
  assert.ok(
    dstBySummerName.some((o) => o.id === "Europe/London"),
    "Should find Europe/London by British Summer Time in July",
  );
  const dstBySummerOffset = filterTimezones(summerOptions, "UTC-04:00");
  assert.ok(
    dstBySummerOffset.some((o) => o.id === "America/New_York"),
    "Should find America/New_York by UTC-04:00 in July",
  );

  // 6. Seasonal offsets for Europe/London and America/New_York using deterministic dates
  const londonWinter = resolveTimezoneOption(
    winterOptions,
    "Europe/London",
    WINTER_DATE,
  );
  const londonSummer = resolveTimezoneOption(
    summerOptions,
    "Europe/London",
    SUMMER_DATE,
  );
  assert.equal(londonWinter.offsetLabel, "UTC+00:00");
  assert.equal(londonSummer.offsetLabel, "UTC+01:00");
  assert.equal(londonWinter.id, "Europe/London");
  assert.equal(londonSummer.id, "Europe/London");
  assert.equal(londonWinter.primaryLabel, "London, United Kingdom");

  const nyWinter = resolveTimezoneOption(
    winterOptions,
    "America/New_York",
    WINTER_DATE,
  );
  const nySummer = resolveTimezoneOption(
    summerOptions,
    "America/New_York",
    SUMMER_DATE,
  );
  assert.equal(nyWinter.offsetLabel, "UTC-05:00");
  assert.equal(nySummer.offsetLabel, "UTC-04:00");
  assert.equal(nyWinter.id, "America/New_York");
  assert.equal(nySummer.id, "America/New_York");
  assert.equal(nyWinter.displayName, "Eastern Time");

  // 7. Half-hour and quarter-hour offsets
  const kathmandu = resolveTimezoneOption(
    winterOptions,
    "Asia/Kathmandu",
    WINTER_DATE,
  );
  assert.equal(kathmandu.offsetMinutes, 345);
  assert.equal(kathmandu.offsetLabel, "UTC+05:45");

  const stJohnsWinter = resolveTimezoneOption(
    winterOptions,
    "America/St_Johns",
    WINTER_DATE,
  );
  const stJohnsSummer = resolveTimezoneOption(
    summerOptions,
    "America/St_Johns",
    SUMMER_DATE,
  );
  assert.equal(stJohnsWinter.offsetLabel, "UTC-03:30");
  assert.equal(stJohnsSummer.offsetLabel, "UTC-02:30");

  const eucla = resolveTimezoneOption(
    winterOptions,
    "Australia/Eucla",
    WINTER_DATE,
  );
  assert.equal(eucla.offsetLabel, "UTC+08:45");
  assert.equal(formatUtcOffset(0), "UTC+00:00");
  assert.equal(formatUtcOffset(-0), "UTC+00:00");

  // 8. Saved identifiers that are aliases or missing from standard list
  const aliasOptions = buildTimezoneOptions({
    date: WINTER_DATE,
    savedTimezone: "Asia/Calcutta",
  });
  const calcuttaOption = resolveTimezoneOption(
    aliasOptions,
    "Asia/Calcutta",
    WINTER_DATE,
  );
  assert.equal(calcuttaOption.id, "Asia/Calcutta");
  assert.equal(calcuttaOption.canonicalId, "Asia/Kolkata");
  assert.equal(calcuttaOption.offsetLabel, "UTC+05:30");
  assert.equal(calcuttaOption.country, "India");

  const missingGmtOptions = buildTimezoneOptions({
    date: WINTER_DATE,
    savedTimezone: "Etc/GMT+5",
  });
  const etcGmtOption = resolveTimezoneOption(
    missingGmtOptions,
    "Etc/GMT+5",
    WINTER_DATE,
  );
  assert.equal(etcGmtOption.id, "Etc/GMT+5");
  assert.equal(etcGmtOption.offsetLabel, "UTC-05:00");
  assert.ok(missingGmtOptions.some((o) => o.id === "Etc/GMT+5"));

  const customSavedOptions = buildTimezoneOptions({
    date: WINTER_DATE,
    savedTimezone: "Legacy/Custom_Zone",
  });
  const customSaved = resolveTimezoneOption(
    customSavedOptions,
    "Legacy/Custom_Zone",
    WINTER_DATE,
  );
  assert.equal(customSaved.id, "Legacy/Custom_Zone");
  assert.equal(customSaved.displayName, "Saved Time Zone");

  // 9. Browser environments without Intl.supportedValuesOf()
  const originalSupportedValuesOf = Intl.supportedValuesOf;
  try {
    Object.defineProperty(Intl, "supportedValuesOf", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    const fallbackCanonical = getAllCanonicalTimezones();
    assert.ok(fallbackCanonical.includes("UTC"));
    assert.ok(fallbackCanonical.includes("Asia/Kolkata"));
    assert.ok(fallbackCanonical.includes("America/New_York"));
    assert.ok(fallbackCanonical.length > 250);

    const noIntlSupportedOptions = buildTimezoneOptions({
      date: WINTER_DATE,
    });
    assert.ok(
      noIntlSupportedOptions.some((o) => o.id === "Asia/Kolkata") &&
        noIntlSupportedOptions.some((o) => o.id === "UTC"),
      "Options must build cleanly without Intl.supportedValuesOf",
    );
    assert.equal(getTimezoneOffsetMinutes("Asia/Kolkata", WINTER_DATE), 330);
    assert.equal(
      getTimezoneDisplayName("Asia/Kolkata", WINTER_DATE),
      "India Standard Time",
    );
    assert.equal(resolveCanonicalTimezoneId("Asia/Calcutta"), "Asia/Kolkata");
    assert.ok(
      matchesTimezoneQuery(kolkataOption, "Kolkata"),
      "Search still works without Intl.supportedValuesOf",
    );
    const detected = detectBrowserTimezone();
    assert.ok(
      detected === null || isValidIanaTimezone(detected.suggestedTimezone),
    );
  } finally {
    Object.defineProperty(Intl, "supportedValuesOf", {
      value: originalSupportedValuesOf,
      configurable: true,
      writable: true,
    });
  }

  // 10. Validation contract (preserve existing saved aliases & reject invalid/raw offsets)
  assert.equal(isValidIanaTimezone("UTC"), true);
  assert.equal(isValidIanaTimezone("Asia/Kolkata"), true);
  assert.equal(isValidIanaTimezone("Asia/Calcutta"), true);
  assert.equal(isValidIanaTimezone("Europe/Kiev"), true);
  assert.equal(isValidIanaTimezone("US/Eastern"), true);
  assert.equal(isValidIanaTimezone("Etc/GMT+5"), true);
  assert.equal(isValidIanaTimezone("+05:30"), false);
  assert.equal(isValidIanaTimezone("UTC+05:30"), false);
  assert.equal(isValidIanaTimezone("Invalid/Timezone"), false);
  assert.equal(isValidIanaTimezone("Mumbai, India"), false);

  const defaultParsed = updateClinicProfileSchema.safeParse({
    name: "Bright Smile Dental",
  });
  assert.equal(defaultParsed.success, true);
  if (defaultParsed.success) {
    assert.equal(defaultParsed.data.timezone, "UTC");
  }

  const validAliasParsed = updateClinicProfileSchema.safeParse({
    name: "Bright Smile Dental",
    timezone: "Asia/Calcutta",
  });
  assert.equal(validAliasParsed.success, true);

  const invalidTzParsed = updateClinicProfileSchema.safeParse({
    name: "Bright Smile Dental",
    timezone: "UTC+05:30",
  });
  assert.equal(invalidTzParsed.success, false);

  console.log("✔ Clinic Timezone Data & Validation Tests Passed!");
}

if (process.argv[1]?.endsWith("timezones.test.ts")) {
  runClinicTimezoneUnitTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("❌ Test failed:", err);
      process.exit(1);
    });
}
