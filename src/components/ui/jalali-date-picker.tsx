"use client";

import { useMemo, useState, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, ChevronLeft, CalendarDays, Clock } from "@/components/ui/icon";
import { cn, faNum } from "@/lib";
import { Select } from "@/components/ui/select";
import { jMonthGrid, J_MONTHS, J_WEEKDAYS_SHORT, toJalali, toGregorian } from "@/lib/jalali";

export interface JalaliDateValue {
  jy: number;
  jm: number;
  jd: number;
}

function isoOfJalali(jy: number, jm: number, jd: number): string {
  const g = toGregorian(jy, jm, jd);
  return `${g.getFullYear()}-${String(g.getMonth() + 1).padStart(2, "0")}-${String(g.getDate()).padStart(2, "0")}`;
}

function jalaliOfIso(iso: string): JalaliDateValue {
  const [y, m, d] = iso.split("-").map(Number);
  return toJalali(new Date(y, m - 1, d));
}

/**
 * Custom Jalali (شمسی) DatePicker — replaces every native date input.
 * Month grid, Saturday-start week, Persian digits, min/max support.
 * Value is a gregorian ISO string (YYYY-MM-DD) for easy API interop;
 * display is fully Jalali.
 */
export function JalaliDatePicker({
  value,
  onChange,
  placeholder = "انتخاب تاریخ",
  min, // ISO
  max, // ISO
  disabled,
  className = "",
  variant = "field",
}: {
  value: string; // "" | "YYYY-MM-DD"
  onChange: (iso: string) => void;
  placeholder?: string;
  min?: string;
  max?: string;
  disabled?: boolean;
  className?: string;
  /** `icon` — compact jump control for the calendar toolbar. */
  variant?: "field" | "icon";
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [panelPos, setPanelPos] = useState<{ top: number; left: number } | null>(null);
  const updatePos = () => {
    if (!open || !rootRef.current) return;
    const r = rootRef.current.getBoundingClientRect();
    const ph = panelRef.current?.offsetHeight ?? 380;
    const wh = window.innerHeight;
    // flip above when there isn't room below
    const top = r.bottom + 6 + ph > wh && r.top - 6 - ph > 0 ? r.top - 6 - ph : r.bottom + 6;
    setPanelPos({ top: Math.max(8, Math.min(top, wh - 40)), left: Math.max(8, Math.min(r.right - 290, window.innerWidth - 298)) });
  };
  useLayoutEffect(() => {
    if (!open) return;
    updatePos();
    // re-measure AFTER the portal mounts (real height) and settle animations
    const id1 = requestAnimationFrame(updatePos);
    const id2 = setTimeout(updatePos, 60);
    return () => { cancelAnimationFrame(id1); clearTimeout(id2); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // live-follow scroll & resize while open
  useEffect(() => {
    if (!open) return;
    const h = () => updatePos();
    window.addEventListener("scroll", h, true);
    window.addEventListener("resize", h);
    return () => {
      window.removeEventListener("scroll", h, true);
      window.removeEventListener("resize", h);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const today = useMemo(() => toJalali(new Date()), []);
  const selected = value ? jalaliOfIso(value) : null;

  const [view, setView] = useState<{ jy: number; jm: number }>(() =>
    selected ?? { jy: today.jy, jm: today.jm },
  );

  useEffect(() => {
    if (selected) setView({ jy: selected.jy, jm: selected.jm });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t)) return; // inside the portalled panel
      if (rootRef.current && !rootRef.current.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  function monthDelta(delta: number) {
    let { jy, jm } = view;
    jm += delta;
    if (jm > 12) { jm = 1; jy += 1; }
    if (jm < 1) { jm = 12; jy -= 1; }
    setView({ jy, jm });
  }

  const grid = jMonthGrid(view.jy, view.jm);

  const label = selected
    ? `${faNum(selected.jd)} ${J_MONTHS[selected.jm - 1]} ${faNum(selected.jy)}`
    : placeholder;

  function isDisabled(jd: number): boolean {
    if (disabled) return true;
    const iso = isoOfJalali(view.jy, view.jm, jd);
    if (min && iso < min) return true;
    if (max && iso > max) return true;
    return false;
  }

  function pick(jd: number) {
    if (isDisabled(jd)) return;
    onChange(isoOfJalali(view.jy, view.jm, jd));
    setOpen(false);
  }

  return (
    <div ref={rootRef} className={cn("relative", className)}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={variant === "icon" ? "برو به تاریخ" : undefined}
        className={cn(
          variant === "icon"
            ? "inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-line bg-white p-0 text-ink-soft transition-colors hover:bg-paper-soft hover:text-ink"
            : "flex h-10 w-full items-center justify-between gap-2 rounded-lg border bg-white px-3.5 text-[13px] text-right transition-colors",
          variant === "field" &&
            (disabled
              ? "cursor-not-allowed border-[#ececf1] bg-paper-soft text-ink-faint"
              : open
                ? "border-ink shadow-[0_0_0_3px_rgba(13,13,13,0.08)]"
                : "border-[#d9d9e0] hover:border-ink/50"),
          variant === "icon" && open && "border-ink text-ink",
        )}
      >
        {variant === "field" && (
          <span className={cn("flex-1 truncate", selected ? "font-medium text-ink" : "text-ink-faint")}>
            {label}
          </span>
        )}
        <CalendarDays className={cn("h-4 w-4 shrink-0", variant === "field" && (selected ? "text-ink" : "text-ink-faint"))} />
      </button>

      {open && typeof document !== "undefined" && createPortal(
        <div ref={panelRef} style={panelPos ? { position: "fixed", top: panelPos.top, left: panelPos.left } : undefined} className="z-[9999] w-[290px] rounded-lg border border-line bg-white p-3 shadow-[0_12px_40px_rgba(0,0,0,0.14)]">
          {/* month header */}
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => monthDelta(-1)}
              className="rounded-md p-1.5 hover:bg-paper-soft"
              aria-label="ماه قبل"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <p className="text-[13px] font-bold">
              {J_MONTHS[view.jm - 1]} {faNum(view.jy)}
            </p>
            <button
              type="button"
              onClick={() => monthDelta(1)}
              className="rounded-md p-1.5 hover:bg-paper-soft"
              aria-label="ماه بعد"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          </div>

          {/* weekday header */}
          <div className="grid grid-cols-7">
            {J_WEEKDAYS_SHORT.map((d, i) => (
              <div key={i} className="py-1.5 text-center text-[11px] font-medium text-ink-soft">
                {d}
              </div>
            ))}
          </div>

          {/* grid */}
          <div className="grid grid-cols-7">
            {grid.map((cell, i) => {
              if (!cell) return <div key={i} className="h-9" />;
              const isSel =
                selected?.jy === cell.jy && selected?.jm === cell.jm && selected?.jd === cell.jd;
              const isToday =
                today.jy === cell.jy && today.jm === cell.jm && today.jd === cell.jd;
              const dis = isDisabled(cell.jd);
              return (
                <button
                  key={i}
                  type="button"
                  disabled={dis}
                  onClick={() => pick(cell.jd)}
                  className={cn(
                    "mx-auto flex h-9 w-9 items-center justify-center rounded-md text-[12px] transition-colors",
                    dis && "cursor-not-allowed text-ink-faint/40",
                    !dis && !isSel && "hover:bg-paper-soft",
                    isToday && !isSel && "border border-ink/30 font-bold",
                    isSel && "bg-ink font-bold text-white",
                  )}
                >
                  {faNum(cell.jd)}
                </button>
              );
            })}
          </div>

          {/* quick: today */}
          <button
            type="button"
            onClick={() => {
              onChange(isoOfJalali(today.jy, today.jm, today.jd));
              setOpen(false);
            }}
            className="mt-2 w-full rounded-md border border-line py-2 text-[12px] text-ink-soft transition-colors hover:bg-paper-soft"
          >
            امروز
          </button>
        </div>
      , document.body)}
    </div>
  );
}

/**
 * Persian time picker — دکمه‌ی تریگر + پنل دو-ستونی (ساعت | دقیقه) قابل اسکرول.
 * جایگزین دو Select تنگ قبلی که انتخاب ساعت را عملاً ناممکن می‌کرد.
 */
export function TimePicker({
  value,
  onChange,
  disabled,
  className = "",
}: {
  value: string; // "HH:MM" | ""
  onChange: (v: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [h, m] = value.split(":").map(Number);
  const hasH = Number.isFinite(h);
  const hasM = Number.isFinite(m);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const hourRef = useRef<HTMLDivElement>(null);
  const minuteRef = useRef<HTMLDivElement>(null);

  const hours = Array.from({ length: 24 }, (_, i) => i);
  const minutes = Array.from({ length: 12 }, (_, i) => i * 5); // گام ۵ دقیقه

  // بستن با کلیک بیرون
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  // اسکرول به مقدار انتخاب‌شده هنگام باز شدن
  useEffect(() => {
    if (!open) return;
    const center = (box: HTMLDivElement | null, sel: string) => {
      const el = box?.querySelector<HTMLElement>(sel);
      if (box && el) box.scrollTop = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    };
    if (hasH) center(hourRef.current, `[data-h="${h}"]`);
    if (hasM) center(minuteRef.current, `[data-m="${m}"]`);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  function setHour(hh: number) {
    onChange(`${String(hh).padStart(2, "0")}:${String(hasM ? m : 0).padStart(2, "0")}`);
  }
  function setMinute(mm: number) {
    onChange(`${String(hasH ? h : 0).padStart(2, "0")}:${String(mm).padStart(2, "0")}`);
    // انتخاب دقیقه = تکمیل انتخاب → بستن پنل
    setOpen(false);
  }

  const display = value ? faNum(value) : "";

  return (
    <div ref={rootRef} className={cn("relative", className)} data-testid="time-picker">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "flex h-10 w-full items-center justify-between gap-2 rounded-md border bg-white px-3.5 text-right text-[13px] transition-colors",
          open ? "border-ink" : "border-[#d9d9e0] hover:border-ink/50",
          disabled && "cursor-not-allowed opacity-60",
        )}
      >
        <span className={cn("flex-1 tabular-nums", display ? "font-medium text-ink" : "text-ink-faint")}>
          {display || "--:--"}
        </span>
        <Clock className="h-4 w-4 shrink-0 text-ink-soft" />
      </button>

      {open && (
        <div className="absolute top-[calc(100%+6px)] right-0 z-50 flex overflow-hidden rounded-xl border border-line bg-white shadow-lg">
          {/* ساعت */}
          <div className="w-[76px] border-l border-line">
            <p className="border-b border-line bg-paper-soft px-2 py-1.5 text-center text-[10px] font-bold text-ink-soft">ساعت</p>
            <div ref={hourRef} className="max-h-56 overflow-y-auto py-1">
              {hours.map((x) => (
                <button
                  key={x}
                  type="button"
                  data-h={x}
                  onClick={() => setHour(x)}
                  className={cn(
                    "block w-full py-1.5 text-center text-[12.5px] tabular-nums transition-colors",
                    hasH && x === h ? "bg-ink font-bold text-white" : "text-ink hover:bg-paper-soft",
                  )}
                >
                  {faNum(String(x).padStart(2, "0"))}
                </button>
              ))}
            </div>
          </div>
          {/* دقیقه */}
          <div className="w-[76px]">
            <p className="border-b border-line bg-paper-soft px-2 py-1.5 text-center text-[10px] font-bold text-ink-soft">دقیقه</p>
            <div ref={minuteRef} className="max-h-56 overflow-y-auto py-1">
              {minutes.map((x) => (
                <button
                  key={x}
                  type="button"
                  data-m={x}
                  onClick={() => setMinute(x)}
                  className={cn(
                    "block w-full py-1.5 text-center text-[12.5px] tabular-nums transition-colors",
                    hasM && x === m ? "bg-ink font-bold text-white" : "text-ink hover:bg-paper-soft",
                  )}
                >
                  {faNum(String(x).padStart(2, "0"))}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
