"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { canMutateDeliveries, canMutateAdmin, isDriver as sessionIsDriver } from "@/lib/roles";
import { fmtDate, fmtDateTime, todayISO, fmtMealCount, deliveryQty, fmtExtraBadge, fmtMealTypeLabel } from "@/lib/format";
import { mealSlotBadgeLabel } from "@/lib/mealSlots";
import StatusPill from "@/components/StatusPill";
import AppSheet from "@/components/AppSheet";
import ExtraMealsSheet from "@/components/ExtraMealsSheet";
import AddExtraMealSheet from "@/components/AddExtraMealSheet";
import { StatusFilterCards } from "@/components/StatusFilterCards";
import { InlineLoader } from "@/components/loaders";
import MarkDeliveredSheet from "@/components/MarkDeliveredSheet";
import { DeliveryProofThumbButton, DeliveryProofSheet, type DeliveryProofTarget } from "@/components/DeliveryProofViewer";
import CursorPaginationBar from "@/components/CursorPaginationBar";
import SearchableSelect from "@/components/SearchableSelect";
import CityFilterSelect from "@/components/CityFilterSelect";
import { CustomerWhatsAppContact } from "@/components/CustomerWhatsAppContact";
import ExpandableNotes from "@/components/ExpandableNotes";
import { markDeliveryWithProof } from "@/lib/deliveries";
import { asPageEnvelope, OPS_DEFAULT_PAGE_SIZE, type AllowedPageSize } from "@/lib/pagination";
import { useCursorPagination } from "@/hooks/useCursorPagination";
import { useQueryLoad } from "@/hooks/useQueryLoad";
import { useTabVisibleRefresh } from "@/hooks/useTabVisibleRefresh";
import { ArrowLeft, ArrowRight, CheckCircle, XCircle, Prohibit, CaretUp, CaretDown, MapPin, Plus, Tag } from "@phosphor-icons/react";

const OFFLINE_QUEUE_KEY = "tiffin_delivery_status_queue";

function fsa(postal?: string) {
  return (postal || "").replace(/\s+/g, "").slice(0, 3).toUpperCase() || "ZZZ";
}

function sortDeliveries(list: any[]) {
  return [...list].sort((a, b) => {
    const ao = a.route_order;
    const bo = b.route_order;
    if (ao != null && bo != null && ao !== bo) return ao - bo;
    if (ao != null && bo == null) return -1;
    if (ao == null && bo != null) return 1;
    const fa = fsa(a.postal_code);
    const fb = fsa(b.postal_code);
    if (fa !== fb) return fa.localeCompare(fb);
    return String(a.customer_name || "").localeCompare(String(b.customer_name || ""));
  });
}

function mapsUrl(d: any) {
  const parts = [d.address, d.apartment, d.postal_code].filter(Boolean).join(", ");
  return `https://maps.google.com/?q=${encodeURIComponent(parts || d.customer_name || "")}`;
}

function readQueue(): { id: string; status: string }[] {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY) || "[]");
  } catch {
    return [];
  }
}

function writeQueue(q: { id: string; status: string }[]) {
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(q));
}

export default function Deliveries() {
  const { session } = useAuth();
  const canMutate = canMutateDeliveries(session);
  const canAddExtra = canMutateAdmin(session);
  const isDriver = useMemo(() => sessionIsDriver(session), [session]);
  const [date, setDate] = useState(todayISO());
  const [items, setItems] = useState<any[]>([]);
  const { loading, painted, paintedRef, run, isAbortError, isInFlight } = useQueryLoad(true);
  const [filter, setFilter] = useState("pending");
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [driverId, setDriverId] = useState("");
  const [mealSlot, setMealSlot] = useState("all");
  const [filterMealTypeId, setFilterMealTypeId] = useState("");
  const [filterCity, setFilterCity] = useState("");
  const [drivers, setDrivers] = useState<{ id: string; name: string; email?: string }[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [labelsBusy, setLabelsBusy] = useState(false);
  const [labelLayout, setLabelLayout] = useState<"sheet" | "roll">("sheet");
  const [confirmBulkDeliver, setConfirmBulkDeliver] = useState(false);
  const [queueLen, setQueueLen] = useState(0);
  const [extraTarget, setExtraTarget] = useState<any | null>(null);
  const [extraBusy, setExtraBusy] = useState(false);
  const [quickExtraOpen, setQuickExtraOpen] = useState(false);
  const [mealTypes, setMealTypes] = useState<{ id: string; name: string; price: number; is_active?: boolean }[]>([]);
  const [deliverTarget, setDeliverTarget] = useState<any | null>(null);
  const [viewingProof, setViewingProof] = useState<DeliveryProofTarget | null>(null);
  const [summary, setSummary] = useState<Record<string, number>>({
    pending: 0, delivered: 0, missed: 0, cancelled: 0, paused: 0, total: 0, meals: 0,
  });
  const [listError, setListError] = useState(false);
  const paging = useCursorPagination({ initialPageSize: OPS_DEFAULT_PAGE_SIZE });

  // Latest-ref pattern: fetchPage/load stay referentially stable (their identity
  // no longer changes when paging state churns), so effects and callbacks that
  // depend on them do not re-fire and re-fetch on pagination updates.
  const filtersRef = useRef({ date, debouncedQ, driverId, mealSlot, filterMealTypeId, filterCity, filter, isDriver });
  filtersRef.current = { date, debouncedQ, driverId, mealSlot, filterMealTypeId, filterCity, filter, isDriver };
  const pageSizeRef = useRef(paging.pageSize);
  pageSizeRef.current = paging.pageSize;
  const pagingRef = useRef(paging);
  pagingRef.current = paging;
  // Bumped after every successful mutation; list responses that started before
  // a mutation landed must not clobber the optimistic row/count updates.
  const mutationEpochRef = useRef(0);

  const applySummaryData = useCallback((raw: any) => {
    setSummary({
      pending: Number(raw?.pending) || 0,
      delivered: Number(raw?.delivered) || 0,
      missed: Number(raw?.missed) || 0,
      cancelled: Number(raw?.cancelled) || 0,
      paused: Number(raw?.paused) || 0,
      total: Number(raw?.total) || 0,
      meals: Number(raw?.meals) || 0,
    });
  }, []);

  const buildSummaryParams = useCallback(() => {
    const f = filtersRef.current;
    const sumParams: Record<string, string> = { date: f.date };
    if (f.debouncedQ) sumParams.q = f.debouncedQ;
    if (!f.isDriver && f.driverId) sumParams.driver_id = f.driverId;
    if (f.mealSlot && f.mealSlot !== "all") sumParams.meal_slot = f.mealSlot;
    if (f.filterMealTypeId) sumParams.meal_type_id = f.filterMealTypeId;
    if (f.filterCity) sumParams.city = f.filterCity;
    return sumParams;
  }, []);

  // Post-mutation counts refresh: silent, best-effort, debounced (~1s) so rapid
  // marks combine into one request. Deliberately outside `run` — it must not
  // compete with list loads for newest-wins or the spinner. Rows were already
  // updated optimistically, so only the counts go stale.
  const summaryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const summarySeqRef = useRef(0);
  const pageAliveRef = useRef(true);
  useEffect(() => {
    pageAliveRef.current = true;
    return () => {
      pageAliveRef.current = false;
      if (summaryTimerRef.current) clearTimeout(summaryTimerRef.current);
    };
  }, []);

  const refreshSummary = useCallback(() => {
    if (summaryTimerRef.current) clearTimeout(summaryTimerRef.current);
    summaryTimerRef.current = setTimeout(async () => {
      const mySeq = ++summarySeqRef.current;
      try {
        const { data } = await api.get(`/deliveries/summary`, { params: buildSummaryParams() });
        if (!pageAliveRef.current || mySeq !== summarySeqRef.current) return; // stale or unmounted
        applySummaryData(data);
      } catch {
        /* counts refresh is best-effort */
      }
    }, 1000);
  }, [applySummaryData, buildSummaryParams]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);

  const fetchPage = useCallback(async (opts: { cursor?: string | null; silent?: boolean; pageSize?: number; hard?: boolean } = {}) => {
    const f = filtersRef.current;
    const mode = opts.silent ? "silent" : opts.hard || !paintedRef.current ? "hard" : "soft";
    const params: Record<string, string> = {
      date: f.date,
      page_size: String(opts.pageSize ?? pageSizeRef.current),
      include_summary: "1",
    };
    if (f.debouncedQ) params.q = f.debouncedQ;
    if (!f.isDriver && f.driverId) params.driver_id = f.driverId;
    if (f.mealSlot && f.mealSlot !== "all") params.meal_slot = f.mealSlot;
    if (f.filterMealTypeId) params.meal_type_id = f.filterMealTypeId;
    if (f.filterCity) params.city = f.filterCity;
    if (f.filter && f.filter !== "all") params.status = f.filter;
    if (opts.cursor) params.cursor = opts.cursor;
    const epoch = mutationEpochRef.current;
    try {
      const result = await run(async (signal) => {
        const { data } = await api.get(`/deliveries`, { params, signal });
        const page = asPageEnvelope<any>(data);
        const raw = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
        let sum = raw?.summary ?? null;
        if (!sum) {
          // Older backend without include_summary — fetch counts separately (best-effort).
          sum = await api.get(`/deliveries/summary`, { params: buildSummaryParams(), signal }).then((r) => r.data).catch(() => null);
        }
        return { page, summary: sum };
      }, { mode, key: `deliveries:${JSON.stringify(params)}` });
      if (!result) return;
      // A mutation landed while this request was in flight — the optimistic rows
      // and the debounced counts refresh are newer; do not clobber them.
      if (epoch !== mutationEpochRef.current) return;
      setListError(false);
      setItems(result.page.items);
      pagingRef.current.applyPageResult(result.page);
      if (result.summary) applySummaryData(result.summary);
    } catch (e: unknown) {
      if (isAbortError(e)) return;
      setListError(true);
      if (!opts.silent) toast.error("Failed to load deliveries");
    }
  }, [run, isAbortError, paintedRef, buildSummaryParams, applySummaryData]);

  // Coalesce filter-triggered fetches (Strict Mode / rapid dep churn)
  useEffect(() => {
    paging.resetToFirstPage();
    const t = setTimeout(() => {
      fetchPage({ cursor: null, hard: true });
    }, 75);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset+fetch on filter identity
  }, [date, debouncedQ, driverId, mealSlot, filterMealTypeId, filterCity, filter, paging.pageSize]);

  const load = useCallback(async (silent = false) => {
    const p = pagingRef.current;
    const c = p.currentPageIndex > 0 ? p.cursorHistory[p.currentPageIndex - 1] ?? null : null;
    await fetchPage({ cursor: c, silent });
  }, [fetchPage]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ data: prov }, staffRes] = await Promise.all([
          api.get("/providers/me"),
          isDriver ? Promise.resolve({ data: [] }) : api.get("/providers/me/staff").catch(() => ({ data: [] })),
        ]);
        if (cancelled) return;
        const types = Array.isArray(prov?.meal_types)
          ? prov.meal_types.map((t: any) => ({
              id: String(t.id),
              name: String(t.name || t.id),
              price: Number(t.price) || 0,
              is_active: t.is_active !== false,
            }))
          : [];
        setMealTypes(types);
        const staff = Array.isArray(staffRes?.data) ? staffRes.data : [];
        setDrivers(
          staff
            .filter((s: any) => (s.role || "admin") === "driver")
            .map((s: any) => ({ id: s.id, name: s.name || s.email || s.id, email: s.email }))
        );
      } catch {
        /* ignore */
      }
    })();
    return () => { cancelled = true; };
  }, [isDriver]);

  useTabVisibleRefresh(
    useCallback(() => {
      if (!paintedRef.current) return;
      void load(true);
    }, [load, paintedRef]),
    { intervalMs: 30000, isBusy: () => isInFlight() },
  );

  const flushQueue = useCallback(async () => {
    const q = readQueue();
    if (!q.length) return;
    const remaining: { id: string; status: string }[] = [];
    for (const item of q) {
      try {
        await api.patch(`/deliveries/${item.id}`, { status: item.status });
      } catch {
        remaining.push(item);
      }
    }
    writeQueue(remaining);
    setQueueLen(remaining.length);
    if (q.length !== remaining.length) {
      mutationEpochRef.current += 1;
      toast.success(`Synced ${q.length - remaining.length} offline update(s)`);
      load(true);
    }
  }, [load]);

  useEffect(() => {
    setQueueLen(readQueue().length);
    flushQueue();
    const onOnline = () => flushQueue();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [flushQueue]);

  async function markDelivered(id: string, file: File | null) {
    if (!canMutate) return;
    mutationEpochRef.current += 1;
    setItems((it) => it.map((d) => (d.id === id ? { ...d, status: "delivered" } : d)));
    try {
      const data = await markDeliveryWithProof(id, file);
      mutationEpochRef.current += 1;
      setItems((it) =>
        it.map((d) =>
          d.id === id ? { ...d, ...data, status: "delivered" } : d,
        ),
      );
      toast.success("Marked delivered");
      void refreshSummary();
    } catch (e: any) {
      if (!file && (!navigator.onLine || !e?.response)) {
        const q = readQueue().filter((x) => x.id !== id);
        q.push({ id, status: "delivered" });
        writeQueue(q);
        setQueueLen(q.length);
        toast.message("Saved offline — will sync when online");
      } else {
        toast.error(e?.response?.data?.detail || "Failed");
        load();
        throw e;
      }
    }
  }

  async function mark(id: string, status: string) {
    if (!canMutate) return;
    mutationEpochRef.current += 1;
    setItems((it) =>
      it.map((d) =>
        d.id === id
          ? { ...d, status, ...(status === "pending" ? { delivery_image_url: null } : {}) }
          : d,
      ),
    );
    try {
      await api.patch(`/deliveries/${id}`, { status });
      mutationEpochRef.current += 1;
      toast.success(`Marked ${status}`);
      void refreshSummary();
    } catch (e: any) {
      if (!navigator.onLine || !e?.response) {
        const q = readQueue().filter((x) => x.id !== id);
        q.push({ id, status });
        writeQueue(q);
        setQueueLen(q.length);
        toast.message("Saved offline — will sync when online");
      } else {
        toast.error(e?.response?.data?.detail || "Failed");
        load();
      }
    }
  }

  async function markAllDelivered() {
    if (!canMutate) return;
    setBulkBusy(true);
    try {
      // Legacy full list for pending IDs in current filter context (no page_size)
      const params: Record<string, string> = { date, status: "pending" };
      if (debouncedQ) params.q = debouncedQ;
      if (!isDriver && driverId) params.driver_id = driverId;
      if (mealSlot && mealSlot !== "all") params.meal_slot = mealSlot;
      if (filterMealTypeId) params.meal_type_id = filterMealTypeId;
      if (filterCity) params.city = filterCity;
      const { data } = await api.get(`/deliveries`, { params });
      const pending = Array.isArray(data) ? data : asPageEnvelope<any>(data).items;
      const ids = pending.map((d: any) => d.id).filter(Boolean);
      if (!ids.length) {
        toast.message("No pending deliveries");
        setConfirmBulkDeliver(false);
        return;
      }
      await api.post("/deliveries/bulk-status", { ids, status: "delivered" });
      mutationEpochRef.current += 1;
      toast.success(`Marked ${ids.length} delivered`);
      setConfirmBulkDeliver(false);
      load();
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Bulk update failed");
    } finally {
      setBulkBusy(false);
    }
  }

  async function reorder(id: string, direction: -1 | 1) {
    if (!canMutate) return;
    // Load full day list for correct route order, then apply swap among full set
    try {
      const { data: raw } = await api.get(`/deliveries`, { params: { date } });
      const full = sortDeliveries(Array.isArray(raw) ? raw : asPageEnvelope<any>(raw).items);
      const idx = full.findIndex((d) => d.id === id);
      const swap = idx + direction;
      if (idx < 0 || swap < 0 || swap >= full.length) return;
      const next = [...full];
      [next[idx], next[swap]] = [next[swap], next[idx]];
      const ordered_ids = next.map((d) => d.id);
      await api.patch("/deliveries/route-order", { date, ordered_ids });
      mutationEpochRef.current += 1;
      load();
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Reorder failed");
      load();
    }
  }

  async function confirmAdjust(args: {
    date: string;
    slots: Array<{
      meal_slot: string;
      quantity: number;
      meal_type_id?: string | null;
      meal_price?: number | null;
      meal_type_lines?: Array<{
        meal_type_id: string;
        quantity: number;
        meal_price?: number | null;
      }>;
    }>;
  }) {
    if (!extraTarget || !canAddExtra) return;
    setExtraBusy(true);
    try {
      const { data } = await api.post("/deliveries/adjust-day", {
        customer_id: extraTarget.customer_id,
        date: args.date || date,
        slots: args.slots.map((s) => ({
          meal_slot: s.meal_slot,
          quantity: s.quantity,
          meal_type_id: s.meal_type_id || undefined,
          meal_price: s.meal_price ?? undefined,
          meal_type_lines: s.meal_type_lines?.length ? s.meal_type_lines : undefined,
        })),
      });
      mutationEpochRef.current += 1;
      toast.success("Meal adjusted");
      load();
      return data;
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to adjust meal");
    } finally {
      setExtraBusy(false);
    }
  }

  function shiftDay(delta: number) {
    const [y, m, day] = date.split("-").map(Number);
    const d = new Date(y, (m || 1) - 1, day || 1);
    d.setDate(d.getDate() + delta);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    setDate(iso);
  }

  const counts = summary;
  const filtered = filter === "all"
    ? items
    : items.filter((d) => (d.status || "pending") === filter);

  const today = todayISO();
  const isFutureDate = date > today;
  const canMarkOutcome = canMutate && !isFutureDate;
  const canCancelPending = canMutate;

  const nextPending = canMarkOutcome ? filtered.find((d) => d.status === "pending") : undefined;

  function markedAtLabel(d: { status?: string; marked_at?: string | null }) {
    if (!d?.marked_at) return null;
    const when = fmtDateTime(d.marked_at);
    if (!when) return null;
    const st = d.status || "pending";
    if (st === "delivered") return `Delivered at ${when}`;
    if (st === "cancelled") return `Cancelled at ${when}`;
    if (st === "missed") return `Missed at ${when}`;
    return `Marked at ${when}`;
  }

  const mealsToday = summary.meals || 0;
  async function printLabels() {
    setLabelsBusy(true);
    try {
      const params: Record<string, string> = { date, layout: labelLayout };
      if (!isDriver && driverId) params.driver_id = driverId;
      if (mealSlot !== "all") params.meal_slot = mealSlot;
      if (filterCity) params.city = filterCity;
      const { data: blob } = await api.get("/deliveries/labels.pdf", { params, responseType: "blob" });
      const pdfBlob = blob instanceof Blob && blob.type ? blob : new Blob([blob], { type: "application/pdf" });
      if (pdfBlob.type && pdfBlob.type.includes("json")) {
        let detail = "Could not make labels";
        try {
          detail = JSON.parse(await pdfBlob.text())?.detail || detail;
        } catch {
          /* ignore */
        }
        throw new Error(typeof detail === "string" ? detail : "Could not make labels");
      }
      const url = URL.createObjectURL(pdfBlob);
      const win = window.open(url, "_blank");
      if (!win) {
        const a = document.createElement("a");
        a.href = url;
        a.download = `labels-${date}.pdf`;
        a.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e: any) {
      let detail = e?.message || "Could not make labels";
      const data = e?.response?.data;
      if (data instanceof Blob) {
        try {
          detail = JSON.parse(await data.text())?.detail || detail;
        } catch {
          /* ignore */
        }
      }
      toast.error(typeof detail === "string" ? detail : "Could not make labels");
    } finally {
      setLabelsBusy(false);
    }
  }

  const hasInputFilter = Boolean(q.trim()) || Boolean(driverId) || mealSlot !== "all" || Boolean(filterMealTypeId) || Boolean(filterCity);

  const statusFilters = [
    { k: "all", label: "All", count: counts.total || 0 },
    { k: "pending", label: "Pending", count: counts.pending || 0 },
    { k: "delivered", label: "Delivered", count: counts.delivered || 0 },
    { k: "missed", label: "Missed", count: counts.missed || 0 },
    { k: "cancelled", label: "Cancelled", count: counts.cancelled || 0 },
    { k: "paused", label: "Paused", count: counts.paused || 0 },
  ];

  return (
    <div className="flex flex-col gap-3 animate-fade-in-up">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-2 sm:gap-3">
        <div>
          <span className="label-overline">Route · by order / area</span>
          <h1 className="font-display font-black text-xl sm:text-2xl mt-0.5">Deliveries</h1>
          {!loading && (summary.total || 0) > 0 ? (
            <p className="text-xs text-muted-foreground mt-1" data-testid="deliveries-meals-total">
              {summary.total} stop{summary.total === 1 ? "" : "s"} · {mealsToday} meal{mealsToday === 1 ? "" : "s"}
            </p>
          ) : null}
          {queueLen > 0 ? (
            <p className="text-xs text-amber-800 mt-1" data-testid="offline-queue-hint">{queueLen} offline update(s) pending sync</p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button data-testid="prev-day" onClick={() => shiftDay(-1)} className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-full bg-white border border-brand-border flex items-center justify-center hover:bg-brand-surface cursor-pointer transition-colors" aria-label="Previous day"><ArrowLeft size={16} /></button>
          <input data-testid="date-picker" type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-11 px-3 rounded-xl bg-white border border-brand-border font-medium" />
          <button data-testid="next-day" onClick={() => shiftDay(1)} className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-full bg-white border border-brand-border flex items-center justify-center hover:bg-brand-surface cursor-pointer transition-colors" aria-label="Next day"><ArrowRight size={16} /></button>
          <div className="inline-flex items-center gap-1.5">
            <select
              data-testid="label-layout"
              value={labelLayout}
              onChange={(e) => setLabelLayout(e.target.value as "sheet" | "roll")}
              className="h-11 px-2 rounded-xl bg-white border border-brand-border text-sm"
              aria-label="Label layout"
            >
              <option value="sheet">A4 sheet (8/page)</option>
              <option value="roll">Label roll (100×60)</option>
            </select>
            <button
              type="button"
              data-testid="print-labels"
              onClick={() => printLabels()}
              disabled={labelsBusy}
              className="h-11 px-4 rounded-full border border-brand-border bg-white text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:bg-brand-surface disabled:opacity-50"
            >
              <Tag size={16} weight="bold" className={labelsBusy ? "animate-pulse" : ""} />
              {labelsBusy ? "Preparing…" : "Labels"}
            </button>
          </div>
          {canAddExtra ? (
            <button
              type="button"
              data-testid="deliveries-add-adjust"
              onClick={() => setQuickExtraOpen(true)}
              className="h-11 px-4 rounded-full border border-brand-border bg-white text-sm font-semibold inline-flex items-center gap-1.5 cursor-pointer hover:bg-brand-surface"
            >
              <Plus size={16} weight="bold" /> Adjust meal
            </button>
          ) : null}
          {canMutate ? (
            <button
              data-testid="bulk-mark-delivered"
              disabled={bulkBusy || isFutureDate || !(counts.pending > 0)}
              onClick={() => setConfirmBulkDeliver(true)}
              className="h-11 px-4 rounded-full bg-secondary text-secondary-foreground text-sm font-semibold disabled:opacity-50 cursor-pointer"
            >
              Mark all delivered
            </button>
          ) : null}
        </div>
      </div>

      {isFutureDate ? (
        <p data-testid="future-date-hint" className="text-sm text-muted-foreground">
          Viewing a future date — you can plan the route and cancel (skip) pending stops. Marking delivered or missed is only for today or past dates.
        </p>
      ) : null}

      {nextPending && canMarkOutcome ? (
        <div data-testid="next-stop" className="sm:hidden card-tinted p-3 border-primary/30 ring-1 ring-primary/20 bg-white">
          <div className="label-overline">Next stop</div>
          <CustomerWhatsAppContact
            customerName={nextPending.customer_name}
            phone={nextPending.phone}
            nameAsLink
            className="mt-0.5"
            testId={`next-name-${nextPending.id}`}
            phoneTestId={`next-phone-${nextPending.id}`}
            phoneClassName="text-xs text-muted-foreground underline-offset-2 hover:underline"
          />
          <div className="text-xs text-muted-foreground truncate">{nextPending.address}{nextPending.postal_code ? ` · ${nextPending.postal_code}` : ""}</div>
          <div className="text-xs font-semibold text-primary mt-1" data-testid={`next-meals-${nextPending.id}`}>{fmtMealCount(nextPending)}</div>
          {(() => {
            const nextMealType = fmtMealTypeLabel(nextPending);
            return nextMealType ? (
              <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`next-meal-type-${nextPending.id}`}>
                {nextMealType}
              </div>
            ) : null;
          })()}
          <div className="mt-2 flex items-center gap-2">
            <a
              href={mapsUrl(nextPending)}
              target="_blank"
              rel="noreferrer"
              data-testid={`next-maps-${nextPending.id}`}
              className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-full border border-brand-border bg-white inline-flex items-center justify-center text-primary"
              aria-label="Open in Maps"
            >
              <MapPin size={18} />
            </a>
            <button
              data-testid={`next-mark-delivered-${nextPending.id}`}
              onClick={() => setDeliverTarget(nextPending)}
              className="flex-1 h-11 rounded-full bg-secondary text-secondary-foreground font-semibold inline-flex items-center justify-center gap-2"
            >
              <CheckCircle size={18} weight="bold" /> Mark delivered
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <input
          data-testid="delivery-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search name, address, notes…"
          className="h-10 w-full px-3 rounded-xl bg-white border border-brand-border text-sm outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
        />
        <div className="flex flex-wrap gap-2" data-testid="delivery-extra-filters">
          {!isDriver ? (
            <div className="min-w-[160px] max-w-xs flex-1 sm:flex-none">
              <SearchableSelect
                testid="delivery-driver-filter"
                value={driverId}
                onChange={setDriverId}
                allowEmpty
                emptyLabel="All drivers"
                options={drivers.map((d) => ({ value: d.id, label: d.name }))}
                inputClassName="h-10 px-3 rounded-xl bg-white border border-brand-border text-sm"
                placeholder="Search driver…"
              />
            </div>
          ) : null}
          <div className="min-w-[140px] max-w-xs flex-1 sm:flex-none">
            <SearchableSelect
              testid="delivery-slot-filter"
              value={mealSlot}
              onChange={setMealSlot}
              options={[
                { value: "all", label: "All slots" },
                { value: "lunch", label: "Lunch" },
                { value: "dinner", label: "Dinner" },
              ]}
              inputClassName="h-10 px-3 rounded-xl bg-white border border-brand-border text-sm"
              placeholder="Search slot…"
            />
          </div>
          <div className="min-w-[160px] max-w-xs flex-1 sm:flex-none">
            <SearchableSelect
              testid="delivery-meal-type-filter"
              value={filterMealTypeId}
              onChange={setFilterMealTypeId}
              allowEmpty
              emptyLabel="All meal types"
              options={mealTypes.map((t) => ({ value: t.id, label: t.name }))}
              inputClassName="h-10 px-3 rounded-xl bg-white border border-brand-border text-sm"
              placeholder="Search meal type…"
            />
          </div>
          <CityFilterSelect
            value={filterCity}
            onChange={setFilterCity}
            testid="delivery-city-filter"
          />
        </div>
        <StatusFilterCards
          testid="delivery-filters"
          value={filter}
          onChange={setFilter}
          options={statusFilters.map((f) => ({ id: f.k, label: f.label, count: f.count }))}
        />
      </div>

      <div className="card-tinted overflow-hidden">
        {loading ? (
          <InlineLoader testid="deliveries-loading" />
        ) : listError && filtered.length === 0 ? (
          <div className="p-4 text-center text-muted-foreground text-sm" data-testid="deliveries-load-error">
            Couldn&apos;t load deliveries for {fmtDate(date)}. The counts above are still from the last successful load.
          </div>
        ) : !painted ? (
          <InlineLoader testid="deliveries-loading" />
        ) : filtered.length === 0 ? (
          <div className="p-4 text-center text-muted-foreground text-sm">
            {!hasInputFilter && filter === "all"
              ? `No deliveries for ${fmtDate(date)}. Nothing scheduled.`
              : !hasInputFilter && filter === "pending"
                ? `No pending deliveries for ${fmtDate(date)}.`
                : `No ${filter === "all" ? "matching" : filter} deliveries for ${fmtDate(date)}. Try a different filter or search.`}
          </div>
        ) : (
          <ul className="divide-y divide-brand-border">
            {filtered.map((d, i) => (
              <li key={d.id} data-testid={`del-row-${d.id}`} className="px-3 py-2.5 flex flex-col gap-2 sm:flex-row sm:items-center hover:bg-brand-surface/60 transition-colors">
                {canMutate ? (
                  <div className="flex flex-row sm:flex-col gap-1 shrink-0">
                    <button
                      data-testid={`route-up-${d.id}`}
                      disabled={i === 0}
                      onClick={() => reorder(d.id, -1)}
                      className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-full border border-brand-border bg-white disabled:opacity-30 inline-flex items-center justify-center cursor-pointer"
                      aria-label="Move up"
                    >
                      <CaretUp size={16} />
                    </button>
                    <button
                      data-testid={`route-down-${d.id}`}
                      disabled={i === filtered.length - 1}
                      onClick={() => reorder(d.id, 1)}
                      className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-full border border-brand-border bg-white disabled:opacity-30 inline-flex items-center justify-center cursor-pointer"
                      aria-label="Move down"
                    >
                      <CaretDown size={16} />
                    </button>
                  </div>
                ) : null}
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground font-medium shrink-0">
                      {d.route_order != null ? `#${d.route_order + 1}` : "—"} · {fsa(d.postal_code)}
                    </span>
                    <CustomerWhatsAppContact
                      customerName={d.customer_name}
                      phone={d.phone}
                      nameAsLink
                      className="min-w-0 truncate"
                      testId={`del-name-${d.id}`}
                      phoneTestId={`del-phone-${d.id}`}
                      phoneClassName="text-xs text-muted-foreground underline-offset-2 hover:underline"
                    />
                    {d.meal_slot === "lunch" || d.meal_slot === "dinner" ? (
                      <span
                        className="text-[10px] uppercase tracking-wide font-semibold shrink-0 px-1.5 py-0.5 rounded bg-brand-surface text-muted-foreground"
                        data-testid={`del-slot-${d.id}`}
                      >
                        {mealSlotBadgeLabel(d.meal_slot)}
                      </span>
                    ) : null}
                    <span
                      className="text-xs font-semibold sm:hidden ml-auto shrink-0 px-2 py-0.5 rounded-full bg-brand-surface text-foreground"
                      data-testid={`del-meals-${d.id}`}
                    >
                      {fmtMealCount(d)}
                      {fmtExtraBadge(d) ? (
                        <span className="ml-1 text-primary font-medium">{fmtExtraBadge(d)}</span>
                      ) : null}
                    </span>
                  </div>
                  {(() => {
                    const mealTypeLabel = fmtMealTypeLabel(d);
                    return mealTypeLabel ? (
                      <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`del-lines-${d.id}`}>
                        {mealTypeLabel}
                      </div>
                    ) : null;
                  })()}
                  <div className="text-xs text-muted-foreground truncate mt-0.5">
                    {d.address}{d.apartment ? ` · ${d.apartment}` : ""}{d.postal_code ? ` · ${d.postal_code}` : ""}
                  </div>
                  <div className="flex flex-col gap-0.5 mt-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <a
                        href={mapsUrl(d)}
                        target="_blank"
                        rel="noreferrer"
                        data-testid={`maps-${d.id}`}
                        className="min-h-[44px] min-w-[44px] px-2 -ml-2 rounded-full text-sm text-primary inline-flex items-center gap-1.5 hover:bg-brand-surface shrink-0"
                        aria-label="Open in Maps"
                      >
                        <MapPin size={16} />
                        <span className="sm:hidden">Maps</span>
                        <span className="hidden sm:inline">Open in Maps</span>
                      </a>
                      {(d.customer_notes || "").trim() ? (
                        <ExpandableNotes
                          text={String(d.customer_notes).trim()}
                          title="Delivery instructions"
                          testId={`del-customer-notes-${d.id}`}
                        />
                      ) : null}
                    </div>
                    {(d.notes || "").trim() &&
                    String(d.notes).trim() !== String(d.customer_notes || "").trim() ? (
                      <ExpandableNotes
                        text={String(d.notes).trim()}
                        title="Ops notes"
                        prefix="Ops: "
                        quoted={false}
                        testId={`del-ops-notes-${d.id}`}
                        className="pl-1 text-[11px] text-muted-foreground/80"
                      />
                    ) : null}
                  </div>
                </div>
                <div
                  className="text-sm font-semibold hidden sm:block shrink-0 px-2.5 py-1 rounded-full bg-brand-surface"
                  data-testid={`del-meals-desktop-${d.id}`}
                >
                  {fmtMealCount(d)}
                  {fmtExtraBadge(d) ? (
                    <span className="ml-1.5 text-primary font-medium text-xs">{fmtExtraBadge(d)}</span>
                  ) : null}
                </div>
                {d.status === "pending" && (canMarkOutcome || canCancelPending || canAddExtra) ? (
                  <div className="flex items-center gap-2 w-full sm:w-auto">
                    {canAddExtra ? (
                      <button
                        type="button"
                        data-testid={`del-adjust-${d.id}`}
                        onClick={() => setExtraTarget(d)}
                        className="h-11 min-h-[44px] px-3 rounded-full border border-brand-border bg-white text-sm inline-flex items-center justify-center gap-1 cursor-pointer hover:bg-brand-surface"
                        aria-label="Adjust meal"
                      >
                        <Plus size={16} />
                        <span className="hidden sm:inline">Adjust</span>
                      </button>
                    ) : null}
                    {canMarkOutcome ? (
                      <>
                        <button data-testid={`mark-delivered-${d.id}`} onClick={() => setDeliverTarget(d)} className="flex-1 sm:flex-none h-11 min-h-[44px] px-4 rounded-full bg-secondary text-secondary-foreground text-sm font-semibold active:scale-95 transition-transform inline-flex items-center justify-center gap-1 cursor-pointer hover:bg-brand-sageDark">
                          <CheckCircle size={16} weight="bold" /> Delivered
                        </button>
                        <button data-testid={`mark-missed-${d.id}`} onClick={() => mark(d.id, "missed")} className="h-11 min-h-[44px] px-3 rounded-full inline-flex items-center justify-center gap-1 text-sm font-medium cursor-pointer transition-colors icon-btn-danger" aria-label="Missed" title="Driver went but could not deliver">
                          <XCircle size={16} className="hidden sm:inline" /> Missed
                        </button>
                      </>
                    ) : null}
                    {canCancelPending ? (
                      <button data-testid={`mark-cancelled-${d.id}`} onClick={() => mark(d.id, "cancelled")} className="h-11 min-h-[44px] px-3 rounded-full inline-flex items-center justify-center gap-1 text-sm font-medium cursor-pointer transition-colors icon-btn-danger" aria-label="Cancel" title="Skip this day: no delivery">
                        <Prohibit size={16} className="hidden sm:inline" /> Cancel
                      </button>
                    ) : null}
                  </div>
                ) : (
                  <div className="flex flex-col items-end gap-1">
                    <div className="flex items-center gap-2 flex-wrap justify-end">
                      {d.delivery_image_url || d.has_delivery_image ? (
                        <DeliveryProofThumbButton delivery={d} onView={setViewingProof} />
                      ) : null}
                      <StatusPill status={d.status} />
                      {canMutate && d.status !== "pending" && d.status !== "paused" && (!isFutureDate || d.status === "cancelled") ? (
                        <button data-testid={`reset-${d.id}`} onClick={() => mark(d.id, "pending")} className="min-h-[44px] px-3 text-xs text-muted-foreground hover:text-foreground cursor-pointer transition-colors">Undo</button>
                      ) : null}
                    </div>
                    {markedAtLabel(d) ? (
                      <div className="text-[11px] text-muted-foreground" data-testid={`del-marked-at-${d.id}`}>
                        {markedAtLabel(d)}
                      </div>
                    ) : null}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      <CursorPaginationBar
        currentPage={paging.currentPage}
        totalPages={paging.totalPages}
        from={paging.from}
        to={paging.to}
        total={paging.total}
        pageSize={paging.pageSize}
        hasMore={paging.hasMore}
        loading={loading}
        onPrev={() => {
          const c = paging.goPrev();
          if (c !== undefined) fetchPage({ cursor: c });
        }}
        onNext={() => {
          const c = paging.goNext();
          if (c !== undefined) fetchPage({ cursor: c });
        }}
        onPageSizeChange={(size: AllowedPageSize) => {
          paging.setPageSize(size);
        }}
      />

      <MarkDeliveredSheet
        open={!!deliverTarget}
        onClose={() => setDeliverTarget(null)}
        delivery={deliverTarget ? { id: deliverTarget.id, customer_name: deliverTarget.customer_name } : null}
        onMark={markDelivered}
      />

      <DeliveryProofSheet delivery={viewingProof} onClose={() => setViewingProof(null)} />

      <AppSheet
        open={confirmBulkDeliver}
        onClose={() => { if (!bulkBusy) setConfirmBulkDeliver(false); }}
        title="Mark all delivered?"
        size="md"
        footer={(
          <div className="flex gap-2">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setConfirmBulkDeliver(false)}
              className="pill-btn btn-outline flex-1 h-11 cursor-pointer disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              data-testid="bulk-mark-delivered-confirm"
              type="button"
              disabled={bulkBusy}
              onClick={markAllDelivered}
              className="pill-btn btn-secondary flex-1 h-11 cursor-pointer disabled:opacity-50"
            >
              {bulkBusy ? "Updating…" : `Mark ${counts.pending || 0} delivered`}
            </button>
          </div>
        )}
      >
        <p className="text-sm text-muted-foreground">
          This will mark <span className="font-semibold text-foreground">{counts.pending || 0}</span> pending
          {" "}deliveries as delivered for <span className="font-semibold text-foreground">{fmtDate(date)}</span>.
          This cannot be undone in bulk — you would need to undo each stop individually.
        </p>
      </AppSheet>

      <ExtraMealsSheet
        open={!!extraTarget}
        onClose={() => setExtraTarget(null)}
        onConfirm={confirmAdjust}
        title={extraTarget ? `Adjust for ${extraTarget.customer_name}` : "Adjust meal"}
        defaultDate={date}
        showDate={false}
        mealPrice={extraTarget ? Number(extraTarget.meal_price) || 0 : undefined}
        mealTypes={mealTypes}
        defaultMealTypeId={extraTarget?.meal_type_id || null}
        defaultMealSlot={extraTarget?.meal_slot || null}
        allowPriceOverride
        customerId={extraTarget?.customer_id}
        customerName={extraTarget?.customer_name}
        busy={extraBusy}
        confirmTestId="del-adjust-confirm"
      />

      <AddExtraMealSheet
        open={quickExtraOpen}
        onClose={() => setQuickExtraOpen(false)}
        onAdded={() => { mutationEpochRef.current += 1; load(); }}
        defaultDate={date}
      />
    </div>
  );
}
