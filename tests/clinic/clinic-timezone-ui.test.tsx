import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ClinicTimezoneCombobox } from "@/components/clinic/clinic-timezone-combobox";
import {
  ClinicProfileFormContent,
  type ClinicProfileOrganization,
} from "@/components/clinic/clinic-profile-form";
import type { UpdateClinicProfileInput } from "@/lib/validations/clinic";

const WINTER_DATE = new Date("2026-01-15T12:00:00Z");
const SUMMER_DATE = new Date("2026-07-15T12:00:00Z");

function setupDom() {
  const happyWindow = new Window({
    url: "http://localhost:3000/dashboard/settings",
  });

  // React 19 act environment flag
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const globalOverrides: Record<string, unknown> = {
    window: happyWindow,
    document: happyWindow.document,
    navigator: happyWindow.navigator,
    HTMLElement: happyWindow.HTMLElement,
    Element: happyWindow.Element,
    Node: happyWindow.Node,
    Event: happyWindow.Event,
    KeyboardEvent: happyWindow.KeyboardEvent,
    MouseEvent: happyWindow.MouseEvent,
    FocusEvent: happyWindow.FocusEvent,
    InputEvent: happyWindow.InputEvent,
    MutationObserver: happyWindow.MutationObserver,
    ResizeObserver: happyWindow.ResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    getComputedStyle: happyWindow.getComputedStyle.bind(happyWindow),
  };

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(globalOverrides)) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  }

  if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }

  return () => {
    for (const [key, descriptor] of prevDescriptors.entries()) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    happyWindow.close();
  };
}

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

function setInputText(input: HTMLInputElement, text: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(input, text);
  input.dispatchEvent(
    new window.InputEvent("input", {
      bubbles: true,
      cancelable: true,
      data: text,
      inputType: "insertText",
    }) as unknown as Event,
  );
}

function dispatchKey(target: Element, key: string) {
  target.dispatchEvent(
    new window.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event,
  );
  target.dispatchEvent(
    new window.KeyboardEvent("keyup", {
      key,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event,
  );
}

function getListboxOptions(): HTMLElement[] {
  return Array.from(document.querySelectorAll('[role="option"]'));
}

export async function runClinicTimezoneUiTests() {
  console.log("▶ Running Clinic Timezone UI & Accessibility Tests...");

  const teardownDom = setupDom();
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);

  try {
    // 1. UTC selection & display
    await act(async () => {
      root!.render(
        createElement(ClinicTimezoneCombobox, {
          value: "UTC",
          onChange: () => {},
          referenceDate: WINTER_DATE,
          detectedTimezoneOverride: null,
        }),
      );
    });
    await flushMicrotasks();

    const input = document.getElementById(
      "clinic-timezone",
    ) as HTMLInputElement;
    assert.ok(input, "Combobox input must render");
    assert.equal(input.getAttribute("role"), "combobox");
    assert.equal(input.getAttribute("aria-haspopup"), "listbox");
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.equal<string>(input.value, "UTC · UTC+00:00");

    const preview = document.querySelector(
      '[data-testid="selected-timezone-preview"]',
    );
    assert.ok(preview?.textContent?.includes("Coordinated Universal Time"));
    assert.ok(preview?.textContent?.includes("UTC+00:00"));

    // 2. Keyboard open (ArrowDown), search, select Asia/Kolkata via Enter
    let selectedTz = "UTC";
    const renderCombobox = async (
      tz: string,
      refDate: Date = WINTER_DATE,
      detected: string | null = null,
    ) => {
      selectedTz = tz;
      await act(async () => {
        root!.render(
          createElement(ClinicTimezoneCombobox, {
            value: selectedTz,
            onChange: (next: string) => {
              selectedTz = next;
            },
            referenceDate: refDate,
            detectedTimezoneOverride: detected,
          }),
        );
      });
      await flushMicrotasks();
    };

    await act(async () => {
      input.focus();
      dispatchKey(input, "ArrowDown");
    });
    await flushMicrotasks();

    assert.equal(
      input.getAttribute("aria-expanded"),
      "true",
      "ArrowDown must open the combobox listbox",
    );
    assert.ok(
      getListboxOptions().length > 200,
      "Opening combobox must list global time zones",
    );

    // Search by city/identifier "Kolkata" and verify 3-line item presentation
    await act(async () => {
      setInputText(input, "Kolkata");
    });
    await flushMicrotasks();

    const kolkataOptions = getListboxOptions();
    assert.ok(
      kolkataOptions.some((el) => el.textContent?.includes("Asia/Kolkata")),
      "Search for Kolkata must match Asia/Kolkata",
    );
    const kolkataItem = kolkataOptions.find((el) =>
      el.textContent?.includes("Asia/Kolkata"),
    )!;
    assert.ok(kolkataItem.textContent?.includes("Mumbai, India"));
    assert.ok(kolkataItem.textContent?.includes("India Standard Time"));
    assert.ok(kolkataItem.textContent?.includes("UTC+05:30"));

    // Press Enter on auto-highlighted option to select Asia/Kolkata
    await act(async () => {
      dispatchKey(input, "Enter");
    });
    await flushMicrotasks();

    assert.equal(selectedTz, "Asia/Kolkata");
    await renderCombobox("Asia/Kolkata", WINTER_DATE, null);
    assert.equal<string>(input.value, "Mumbai, India · UTC+05:30");
    assert.equal(input.getAttribute("aria-expanded"), "false");

    const kolkataPreview = document.querySelector(
      '[data-testid="selected-timezone-preview"]',
    );
    assert.ok(kolkataPreview?.textContent?.includes("Mumbai, India"));
    assert.ok(kolkataPreview?.textContent?.includes("India Standard Time"));
    assert.ok(kolkataPreview?.textContent?.includes("UTC+05:30"));
    assert.ok(kolkataPreview?.textContent?.includes("Asia/Kolkata"));

    // 3. Escape closes popup and restores selected compact label
    await act(async () => {
      input.focus();
      dispatchKey(input, "ArrowDown");
    });
    await flushMicrotasks();
    await act(async () => {
      setInputText(input, "London");
    });
    await flushMicrotasks();
    assert.ok(
      getListboxOptions().some((el) =>
        el.textContent?.includes("Europe/London"),
      ),
    );
    await act(async () => {
      dispatchKey(input, "Escape");
    });
    await flushMicrotasks();
    assert.equal(input.getAttribute("aria-expanded"), "false");
    assert.equal<string>(
      input.value,
      "Mumbai, India · UTC+05:30",
      "Escape must restore previously selected timezone label",
    );

    // 4. Search by UTC offset ("UTC-05:00") and DST seasonal name ("British Summer Time")
    await act(async () => {
      input.focus();
      dispatchKey(input, "ArrowDown");
      setInputText(input, "UTC-05:00");
    });
    await flushMicrotasks();
    assert.ok(
      getListboxOptions().some((el) =>
        el.textContent?.includes("America/New_York"),
      ),
      "Searching UTC-05:00 in winter must surface America/New_York",
    );
    await act(async () => {
      dispatchKey(input, "Escape");
    });
    await flushMicrotasks();

    // 5. Seasonal offsets for Europe/London and America/New_York (winter vs summer)
    await renderCombobox("Europe/London", WINTER_DATE, null);
    assert.equal<string>(input.value, "London, United Kingdom · UTC+00:00");
    await renderCombobox("Europe/London", SUMMER_DATE, null);
    assert.equal<string>(input.value, "London, United Kingdom · UTC+01:00");

    await renderCombobox("America/New_York", WINTER_DATE, null);
    assert.equal<string>(
      input.value,
      "New York City, United States · UTC-05:00",
    );
    await renderCombobox("America/New_York", SUMMER_DATE, null);
    assert.equal<string>(
      input.value,
      "New York City, United States · UTC-04:00",
    );

    // 6. Existing saved alias ("Asia/Calcutta") and missing list identifier ("Etc/GMT+5")
    await renderCombobox("Asia/Calcutta", WINTER_DATE, null);
    assert.equal<string>(input.value, "Calcutta, India · UTC+05:30");
    const aliasPreview = document.querySelector(
      '[data-testid="selected-timezone-preview"]',
    );
    assert.ok(aliasPreview?.textContent?.includes("Asia/Calcutta"));
    assert.ok(aliasPreview?.textContent?.includes("Canonical: Asia/Kolkata"));

    await renderCombobox("Etc/GMT+5", WINTER_DATE, null);
    assert.ok(input.value.includes("UTC-05:00"));

    // 7. Browser detected timezone suggestion (convenience, no auto-overwrite)
    await renderCombobox("UTC", WINTER_DATE, "Asia/Kolkata");
    assert.equal(
      selectedTz,
      "UTC",
      "Detected timezone must not silently overwrite saved UTC",
    );
    const suggestion = document.querySelector(
      '[data-testid="detected-timezone-suggestion"]',
    );
    assert.ok(suggestion?.textContent?.includes("Asia/Kolkata"));
    const useBtn = suggestion?.querySelector("button");
    assert.ok(useBtn, "Suggestion must render 'Use detected' button");
    await act(async () => {
      useBtn!.click();
    });
    await flushMicrotasks();
    assert.equal(selectedTz, "Asia/Kolkata");

    // Invalid detected timezone must not crash or render suggestion
    await renderCombobox("UTC", WINTER_DATE, "Invalid/Zone");
    assert.equal(
      document.querySelector('[data-testid="detected-timezone-suggestion"]'),
      null,
    );

    // 8. Browser environment without Intl.supportedValuesOf()
    const origSupportedValuesOf = Intl.supportedValuesOf;
    try {
      Object.defineProperty(Intl, "supportedValuesOf", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      await renderCombobox("Asia/Kolkata", WINTER_DATE, null);
      assert.equal<string>(input.value, "Mumbai, India · UTC+05:30");
    } finally {
      Object.defineProperty(Intl, "supportedValuesOf", {
        value: origSupportedValuesOf,
        configurable: true,
        writable: true,
      });
    }

    // 9 & 10. ClinicProfileFormContent: org switching, saving, resetting, and restoring
    const orgA: ClinicProfileOrganization = {
      id: "org-nyc",
      name: "Manhattan Dental",
      description: null,
      logoUrl: null,
      phone: null,
      email: null,
      address: null,
      timezone: "America/New_York",
    };
    const orgB: ClinicProfileOrganization = {
      id: "org-tyo",
      name: "Tokyo Smile",
      description: null,
      logoUrl: null,
      phone: null,
      email: null,
      address: null,
      timezone: "Asia/Tokyo",
    };

    const savedPayloads: UpdateClinicProfileInput[] = [];
    const renderForm = async (org: ClinicProfileOrganization) => {
      await act(async () => {
        root!.render(
          createElement(ClinicProfileFormContent, {
            activeOrganization: org,
            onSaveProfile: async (payload: UpdateClinicProfileInput) => {
              savedPayloads.push(payload);
            },
            timezoneReferenceDate: WINTER_DATE,
            detectedTimezoneOverride: null,
          }),
        );
      });
      await flushMicrotasks();
    };

    await renderForm(orgA);
    const formInput = document.getElementById(
      "clinic-timezone",
    ) as HTMLInputElement;
    assert.equal(formInput.value, "New York City, United States · UTC-05:00");

    // Change selection to Asia/Kolkata via keyboard
    await act(async () => {
      formInput.focus();
      dispatchKey(formInput, "ArrowDown");
      setInputText(formInput, "Asia/Kolkata");
    });
    await flushMicrotasks();
    await act(async () => {
      dispatchKey(formInput, "Enter");
    });
    await flushMicrotasks();
    assert.equal(formInput.value, "Mumbai, India · UTC+05:30");

    // Click Reset -> restores orgA's saved America/New_York
    const buttons = Array.from(document.querySelectorAll("button"));
    const resetButton = buttons.find((b) => b.textContent?.includes("Reset"));
    assert.ok(resetButton, "Reset button must exist");
    await act(async () => {
      resetButton!.click();
    });
    await flushMicrotasks();
    assert.equal(
      formInput.value,
      "New York City, United States · UTC-05:00",
      "Reset must restore saved organization timezone",
    );

    // Select Europe/London and submit -> saves canonical identifier "Europe/London"
    await act(async () => {
      formInput.focus();
      dispatchKey(formInput, "ArrowDown");
      setInputText(formInput, "Europe/London");
    });
    await flushMicrotasks();
    await act(async () => {
      dispatchKey(formInput, "Enter");
    });
    await flushMicrotasks();
    assert.equal(formInput.value, "London, United Kingdom · UTC+00:00");

    const form = document.querySelector("form");
    assert.ok(form, "Form must render");
    await act(async () => {
      form!.dispatchEvent(
        new window.Event("submit", {
          bubbles: true,
          cancelable: true,
        }) as unknown as Event,
      );
    });
    await flushMicrotasks();

    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0]?.timezone, "Europe/London");
    assert.ok(
      document.body.textContent?.includes(
        "Clinic profile updated successfully.",
      ),
    );

    // Switch organization to orgB -> form synchronizes to Asia/Tokyo
    await renderForm(orgB);
    assert.equal(formInput.value, "Tokyo, Japan · UTC+09:00");
    const formPreview = document.querySelector(
      '[data-testid="selected-timezone-preview"]',
    );
    assert.ok(formPreview?.textContent?.includes("Asia/Tokyo"));
  } finally {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    teardownDom();
  }

  console.log("✔ Clinic Timezone UI & Accessibility Tests Passed!");
}

if (process.argv[1]?.endsWith("clinic-timezone-ui.test.tsx")) {
  runClinicTimezoneUiTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("❌ Test failed:", err);
      process.exit(1);
    });
}
