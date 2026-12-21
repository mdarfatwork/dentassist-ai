"use client";

import { useEffect, useMemo, useState } from "react";
import {
  buildTimezoneOptions,
  detectBrowserTimezone,
  isValidIanaTimezone,
  matchesTimezoneQuery,
  resolveCanonicalTimezoneId,
  resolveTimezoneOption,
  type TimezoneOption,
} from "@/lib/clinic/timezones";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";
import { Button } from "@/components/ui/button";

export interface ClinicTimezoneComboboxProps {
  readonly id?: string;
  readonly value: string;
  readonly onChange: (timezone: string) => void;
  readonly disabled?: boolean;
  readonly error?: string;
  /** Optional reference date for deterministic offset rendering in tests */
  readonly referenceDate?: Date;
  /** Optional override for detected browser timezone in tests */
  readonly detectedTimezoneOverride?: string | null;
}

export function ClinicTimezoneCombobox({
  id = "clinic-timezone",
  value,
  onChange,
  disabled = false,
  error,
  referenceDate,
  detectedTimezoneOverride,
}: Readonly<ClinicTimezoneComboboxProps>) {
  const [liveDate, setLiveDate] = useState<Date>(() => new Date());
  const [clientDetected, setClientDetected] = useState<string | null>(null);

  const activeDate = referenceDate ?? liveDate;

  useEffect(() => {
    if (referenceDate) {
      return;
    }

    const refreshDate = () => setLiveDate(new Date());
    const intervalId = window.setInterval(refreshDate, 60_000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshDate();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [referenceDate]);

  const timezoneOptions = useMemo(
    () =>
      buildTimezoneOptions({
        date: activeDate,
        savedTimezone: value,
      }),
    [activeDate, value],
  );

  const selectedOption = useMemo(
    () => resolveTimezoneOption(timezoneOptions, value, activeDate),
    [timezoneOptions, value, activeDate],
  );

  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const describedBy = error ? `${helpId} ${errorId}` : helpId;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <Combobox<TimezoneOption>
          items={timezoneOptions}
          value={selectedOption}
          onValueChange={(nextOption) => {
            if (nextOption) {
              onChange(nextOption.id);
            }
          }}
          isItemEqualToValue={(a, b) => a?.id === b?.id}
          itemToStringLabel={(item) => item?.compactLabel ?? ""}
          itemToStringValue={(item) => item?.id ?? ""}
          filter={(item, query) => matchesTimezoneQuery(item, query)}
          autoHighlight
          disabled={disabled}
          onOpenChange={(open) => {
            if (open && !referenceDate) {
              setLiveDate(new Date());
            }
          }}
        >
          <ComboboxInput
            id={id}
            placeholder="Search city, country, timezone, or UTC offset..."
            className="w-full"
            showClear
            aria-invalid={Boolean(error)}
            aria-describedby={describedBy}
          />
          <ComboboxContent className="w-(--anchor-width) min-w-[min(23rem,calc(100vw-2rem))]">
            <ComboboxEmpty className="py-4 text-xs text-muted-foreground text-center">
              No matching timezone found.
            </ComboboxEmpty>
            <ComboboxList className="max-h-68 divide-y divide-border/40">
              {(option: TimezoneOption) => (
                <ComboboxItem
                  key={option.id}
                  value={option}
                  className="py-1.5 pr-7 pl-2.5"
                >
                  <div className="flex w-full min-w-0 items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-foreground">
                        {option.primaryLabel}
                      </div>
                      <div className="flex items-center gap-1.5 truncate text-[11px] font-normal text-muted-foreground">
                        <span className="truncate">{option.displayName}</span>
                        <code className="shrink-0 font-mono text-[10px] text-muted-foreground/80">
                          {option.id}
                        </code>
                      </div>
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      {option.localTimeLabel && (
                        <div
                          suppressHydrationWarning
                          className="font-mono text-[11px] font-medium text-foreground"
                        >
                          {option.localTimeLabel}
                        </div>
                      )}
                      <div
                        suppressHydrationWarning
                        className="font-mono text-[10px] text-muted-foreground"
                      >
                        {option.offsetLabel}
                      </div>
                    </div>
                  </div>
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </div>

      {error && (
        <p id={errorId} className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
