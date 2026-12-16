"use client";

import React, { useCallback, useEffect, useState, useTransition } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { ArrowLeft, ForkKnife, PencilSimple, Plus, Prohibit } from "@phosphor-icons/react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { canMutateAdmin, canSeePricing } from "@/lib/roles";
import { fmtCAD, fmtDate, fmtDateTime, WEEKDAYS, todayISO, todayISOInTimezone, fmtMealCount, fmtExtraBadge } from "@/lib/format";
import StatusPill from "@/components/StatusPill";
import RecordPaymentSheet from "@/components/RecordPaymentSheet";
import ExtraMealsSheet from "@/components/ExtraMealsSheet";
import { DeliveryProofThumbButton, DeliveryProofSheet, type DeliveryProofTarget } from "@/components/DeliveryProofViewer";
import { insightsParams, type CustomerInsights, type CustomerTimelineEvent, type MealSlotFilter, type PeriodKey } from "@/lib/analytics";
import { KpiCard } from "@/components/analytics/KpiCard";
import { PeriodToggle } from "@/components/analytics/PeriodToggle";
import { HighlightsPanel } from "@/components/analytics/HighlightsPanel";
import { DeliveryTrendChart } from "@/components/analytics/DeliveryTrendChart";
import { CollectionsChart } from "@/components/analytics/CollectionsChart";
import { AgingChart } from "@/components/analytics/AgingChart";
import { InlineLoader, KpiSkeleton, PageLoader, SectionSkeleton } from "@/components/loaders";
import { customerSlotSummary } from "@/lib/mealSlots";
import MenuWeekPanel from "@/components/MenuWeekPanel";
import type { MenuWeek } from "@/lib/menuPlan";
import { fetchWhatsappFeaturesEnabled } from "@/lib/whatsapp-features";
import CursorPaginationBar from "@/components/CursorPaginationBar";
import ExpandableNotes from "@/components/ExpandableNotes";
import { asPageEnvelope, DEFAULT_PAGE_SIZE, type AllowedPageSize } from "@/lib/pagination";
import { useCursorPagination } from "@/hooks/useCursorPagination";

type Tab = "overview" | "analysis" | "deliveries" | "payments" | "pauses" | "menu" | "notes";

/** Monthly and day-cycle both bill a flat plan fee rather than per delivered meal. */
function isFlatBillingMode(mode?: string | null): boolean {
  return mode === "monthly_flat" || mode === "cycle_flat";
}

function stagger(index: number) {
  return { animationDelay: `${index * 70}ms` } as React.CSSProperties;
}

const VALID_TABS: Tab[] = [
  "overview",
  "analysis",
  "deliveries",
  "payments",
  "pauses",
  "menu",
  "notes",
];

function tabBtn(active: boolean, label: string, onClick: () => void, testid: string) {
  return (
    <button
      data-testid={testid}
      onClick={onClick}
      className={`snap-start shrink-0 px-3.5 h-11 min-h-[44px] rounded-full text-sm font-medium border cursor-pointer transition-colors ${
        active ? "bg-primary text-primary-foreground border-primary" : "bg-white border-brand-border hover:bg-brand-surface"
      }`}
    >
      {label}
    </button>
  );
}

function percent(value?: number) {
  return `${Number(value || 0).toFixed(1)}%`;
}

type TimelinePage = { events: CustomerTimelineEvent[]; next_cursor?: string | null; has_more?: boolean };

function TimelineLoadMore({ loading, onClick, testId }: { loading: boolean; onClick: () => void; testId: string }) {
  return (
    <div className="p-3 border-t border-brand-border">
      <button
        type="button"
        data-testid={testId}
        disabled={loading}
        onClick={onClick}
        className="pill-btn btn-outline w-full h-11 disabled:opacity-50"
      >
        {loading ? "Loading…" : "Load more"}
      </button>
    </div>
  );
}

function timelineLabel(ev: CustomerTimelineEvent) {
  if (ev.comment) return ev.comment.split(" · ")[0] || ev.comment;
  if (ev.type === "delivery") return `Delivery ${ev.data?.status || ""}`.trim();
  if (ev.type === "payment") return `Payment ${ev.data?.status || ""}`.trim();
  if (ev.type === "pause") return "Pause window";
  if (ev.type === "note") return "Notes";
  return ev.type;
}

function timelineDetail(ev: CustomerTimelineEvent, showMoney: boolean) {
  if (ev.comment) {
    const rest = ev.comment.includes(" · ") ? ev.comment.split(" · ").slice(1).join(" · ") : "";
    if (ev.type === "payment" && showMoney) {
      return `${fmtCAD(ev.data?.amount || 0)}${rest ? ` · ${rest}` : ""}`;
    }
    if (rest) return rest;
    if (ev.type === "payment" && showMoney) return fmtCAD(ev.data?.amount || 0);
    return fmtDate(ev.date || "") || "—";
  }
  if (ev.type === "delivery") {
    const qty = Math.max(1, Number(ev.data?.quantity) || 1);
    const meals = qty === 1 ? "1 meal" : `${qty} meals`;
    return showMoney
      ? `${fmtDate(ev.date || "")} · ${fmtCAD(ev.data?.meal_price || 0)}${qty > 1 ? ` · ${meals}` : ""}`
      : `${fmtDate(ev.date || "")} · ${meals}`;
  }
  if (ev.type === "payment") {
    if (showMoney) {
      return `${fmtCAD(ev.data?.amount || 0)}${ev.data?.reference ? ` · ${ev.data.reference}` : ""}`;
    }
    return ev.data?.reference ? String(ev.data.reference) : "Payment";
  }
  if (ev.type === "pause") return `${fmtDate(ev.data?.start || "")} → ${fmtDate(ev.data?.end || "")}`;
  if (ev.type === "note") return String(ev.data?.notes || "").trim() || "—";
  return ev.date || ev.at || "—";
}

export default function CustomerDetail() {
  const params = useParams();
  const id = params?.id as string;
  const router = useRouter();
  const searchParams = useSearchParams();
  const { session } = useAuth();
  const canMutate = canMutateAdmin(session);
  const showMoney = canSeePricing(session);
  const initialTab = (() => {
    const raw = searchParams.get("tab");
    return VALID_TABS.includes(raw as Tab) ? (raw as Tab) : "overview";
  })();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [c, setC] = useState<any>(null);
  const [notesDraft, setNotesDraft] = useState("");
  const [kitchenNotesDraft, setKitchenNotesDraft] = useState("");
  const [savingNotes, setSavingNotes] = useState(false);
  const [period, setPeriod] = useState<PeriodKey>("30d");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState(todayISO());
  const [mealSlot, setMealSlot] = useState<MealSlotFilter>("all");
  const [insights, setInsights] = useState<CustomerInsights | null>(null);
  const [timeline, setTimeline] = useState<CustomerTimelineEvent[]>([]);
  const [timelineCursor, setTimelineCursor] = useState<string | null>(null);
  const [timelineLoadingMore, setTimelineLoadingMore] = useState(false);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [recordOpen, setRecordOpen] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);
  const [extraBusy, setExtraBusy] = useState(false);
  const [waEnabled, setWaEnabled] = useState(false);
  const [mealTypes, setMealTypes] = useState<{ id: string; name: string; price: number; is_active?: boolean }[]>([]);
  const [viewingProof, setViewingProof] = useState<DeliveryProofTarget | null>(null);
  const [customerDeliveries, setCustomerDeliveries] = useState<any[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = useState(false);
  const [cancellingDeliveryId, setCancellingDeliveryId] = useState<string | null>(null);
  const deliveriesPaging = useCursorPagination({ initialPageSize: DEFAULT_PAGE_SIZE });
  const [customerPayments, setCustomerPayments] = useState<any[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const paymentsPaging = useCursorPagination({ initialPageSize: DEFAULT_PAGE_SIZE });
  const [menuWeek, setMenuWeek] = useState<MenuWeek | null>(null);
  const [savingChoices, setSavingChoices] = useState(false);
  const [resetPw, setResetPw] = useState("");
  const [resetPwConfirm, setResetPwConfirm] = useState("");
  const [resetPwBusy, setResetPwBusy] = useState(false);
  const [kitchenTimezone, setKitchenTimezone] = useState<string>("America/Toronto");
  const kitchenToday = todayISOInTimezone(kitchenTimezone);

  async function handleResetLoginPassword() {
    if (resetPw.length < 6) {
      toast.error("Password must be at least 6 characters");
      return;
    }
    if (resetPw !== resetPwConfirm) {
      toast.error("Passwords do not match");
      return;
    }
    setResetPwBusy(true);
    try {
      await api.post(`/customers/${id}/reset-login-password`, { password: resetPw });
      toast.success("Temporary password set. Customer must change it on next login.");
      setResetPw("");
      setResetPwConfirm("");
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || "Could not reset password");
    } finally {
      setResetPwBusy(false);
    }
  }

  async function load() {
    try {
      const [{ data }, enabled, provRes] = await Promise.all([
        api.get(`/customers/${id}`),
        fetchWhatsappFeaturesEnabled(),
        api.get("/providers/me").catch(() => ({ data: null })),
      ]);
      setC(data);
      setNotesDraft(data.notes || "");
      setKitchenNotesDraft(typeof data.kitchen_notes === "string" ? data.kitchen_notes : "");
      setWaEnabled(enabled);
      const types = Array.isArray(provRes?.data?.meal_types)
        ? provRes.data.meal_types.map((t: any) => ({
            id: String(t.id),
            name: String(t.name || t.id),
            price: Number(t.price) || 0,
            is_active: t.is_active !== false,
          }))
        : [];
      setMealTypes(types);
      setKitchenTimezone(
        String(provRes?.data?.settings?.timezone || "America/Toronto").trim() || "America/Toronto",
      );
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Customer not found");
      router.push("/provider/customers");
    }
  }

  async function loadMenuChoices() {
    try {
      const { data } = await api.get<MenuWeek>(`/customers/${id}/menu-choices`);
      setMenuWeek(data?.enabled ? data : null);
    } catch {
      setMenuWeek(null);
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
    if (!id) return;
    setExtraBusy(true);
    try {
      const { data } = await api.post("/deliveries/adjust-day", {
        customer_id: id,
        date: args.date,
        slots: args.slots.map((s) => ({
          meal_slot: s.meal_slot,
          quantity: s.quantity,
          meal_type_id: s.meal_type_id || undefined,
          meal_price: s.meal_price ?? undefined,
          meal_type_lines: s.meal_type_lines?.length ? s.meal_type_lines : undefined,
        })),
      });
      toast.success("Meal adjusted");
      load();
      if (tab === "deliveries") {
        const c2 = deliveriesPaging.currentPageIndex > 0 ? deliveriesPaging.cursorHistory[deliveriesPaging.currentPageIndex - 1] ?? null : null;
        fetchDeliveries({ cursor: c2 });
      }
      return data;
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to adjust meal");
    } finally {
      setExtraBusy(false);
    }
  }

  async function loadAnalysis(opts?: {
    period?: PeriodKey;
    start?: string;
    end?: string;
    meal_slot?: MealSlotFilter;
  }) {
    if (!id) return;
    const nextPeriod = opts?.period ?? period;
    const start = opts?.start ?? customStart;
    const end = opts?.end ?? customEnd;
    const slot = opts?.meal_slot ?? mealSlot;
    if (nextPeriod === "custom" && (!start || !end)) {
      toast.error("Choose From and To dates for a custom range");
      return;
    }
    setAnalysisLoading(true);
    try {
      const [insightsRes, timelineRes] = await Promise.all([
        api.get<CustomerInsights>(`/customers/${id}/insights`, {
          params: insightsParams({ period: nextPeriod, start, end, meal_slot: slot }),
        }),
        api.get<TimelinePage>(`/customers/${id}/timeline`),
      ]);
      setInsights(insightsRes.data);
      setTimeline(timelineRes.data.events || []);
      setTimelineCursor(timelineRes.data.next_cursor ?? null);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to load analysis");
    } finally {
      setAnalysisLoading(false);
    }
  }

  const reloadTimeline = useCallback(() => {
    api.get<TimelinePage>(`/customers/${id}/timeline`)
      .then((res) => {
        setTimeline(res.data.events || []);
        setTimelineCursor(res.data.next_cursor ?? null);
      })
      .catch(() => {});
  }, [id]);

  const loadMoreTimeline = useCallback(async () => {
    if (!timelineCursor || timelineLoadingMore) return;
    setTimelineLoadingMore(true);
    try {
      const { data } = await api.get<TimelinePage>(`/customers/${id}/timeline`, {
        params: { cursor: timelineCursor },
      });
      setTimeline((prev) => [...prev, ...(data.events || [])]);
      setTimelineCursor(data.next_cursor ?? null);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to load more activity");
    } finally {
      setTimelineLoadingMore(false);
    }
  }, [id, timelineCursor, timelineLoadingMore]);

  const fetchDeliveries = useCallback(async (opts: { cursor?: string | null } = {}) => {
    if (!id) return;
    setDeliveriesLoading(true);
    try {
      const params = new URLSearchParams({ page_size: String(deliveriesPaging.pageSize) });
      if (opts.cursor) params.set("cursor", opts.cursor);
      const { data } = await api.get(`/customers/${id}/deliveries?${params.toString()}`);
      const page = asPageEnvelope<any>(data);
      setCustomerDeliveries(page.items);
      deliveriesPaging.applyPageResult(page);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to load deliveries");
    } finally {
      setDeliveriesLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deliveriesPaging.applyPageResult is stable
  }, [id, deliveriesPaging.pageSize]);

  async function cancelCustomerDelivery(deliveryId: string) {
    if (!canMutate || cancellingDeliveryId) return;
    setCancellingDeliveryId(deliveryId);
    try {
      const { data } = await api.patch(`/deliveries/${deliveryId}`, { status: "cancelled" });
      setCustomerDeliveries((prev) =>
        prev.map((d) => (d.id === deliveryId ? { ...d, ...data } : d)),
      );
      toast.success("Delivery cancelled");
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Could not cancel delivery");
    } finally {
      setCancellingDeliveryId(null);
    }
  }

  function deliveryMarkedAtLabel(d: { status?: string; marked_at?: string | null }) {
    if (!d?.marked_at) return null;
    const when = fmtDateTime(d.marked_at);
    if (!when) return null;
    const st = d.status || "pending";
    if (st === "delivered") return `Delivered at ${when}`;
    if (st === "cancelled") return `Cancelled at ${when}`;
    if (st === "missed") return `Missed at ${when}`;
    return `Marked at ${when}`;
  }

  const fetchPayments = useCallback(async (opts: { cursor?: string | null } = {}) => {
    if (!id) return;
    setPaymentsLoading(true);
    try {
      const params = new URLSearchParams({ page_size: String(paymentsPaging.pageSize) });
      if (opts.cursor) params.set("cursor", opts.cursor);
      const { data } = await api.get(`/customers/${id}/payments?${params.toString()}`);
      const page = asPageEnvelope<any>(data);
      setCustomerPayments(page.items);
      paymentsPaging.applyPageResult(page);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed to load payments");
    } finally {
      setPaymentsLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paymentsPaging.applyPageResult is stable
  }, [id, paymentsPaging.pageSize]);

  useEffect(() => {
    if (id) load();
  }, [id]);

  useEffect(() => {
    if (tab === "menu" && id) {
      void loadMenuChoices();
    }
  }, [tab, id]);

  useEffect(() => {
    const raw = searchParams.get("tab");
    if (VALID_TABS.includes(raw as Tab)) setTab(raw as Tab);
  }, [searchParams]);

  useEffect(() => {
    if (tab === "analysis" && id) loadAnalysis({ period });
  }, [tab, id]);

  useEffect(() => {
    if (tab === "deliveries" && id) {
      deliveriesPaging.resetToFirstPage();
      fetchDeliveries({ cursor: null });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset+fetch when tab opens or page size changes
  }, [tab, id, deliveriesPaging.pageSize]);

  useEffect(() => {
    if (tab === "payments" && id) {
      paymentsPaging.resetToFirstPage();
      fetchPayments({ cursor: null });
      // Per-meal: also refresh timeline for mixed meals+payments ledger
      if (!isFlatBillingMode(c?.billing?.billing_mode)) {
        reloadTimeline();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset+fetch when tab opens or page size changes
  }, [tab, id, paymentsPaging.pageSize, c?.billing?.billing_mode]);

  async function saveMenuChoices(choices: Record<string, string[]>) {
    setSavingChoices(true);
    try {
      const { data } = await api.put<MenuWeek>(`/customers/${id}/menu-choices`, { choices });
      setMenuWeek(data);
      toast.success("Menu choices saved");
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Could not save menu choices");
    } finally {
      setSavingChoices(false);
    }
  }

  function selectTab(next: Tab) {
    setTab(next);
    const url = next === "overview" ? `/provider/customers/${id}` : `/provider/customers/${id}?tab=${next}`;
    router.replace(url, { scroll: false });
  }

  function changePeriod(next: PeriodKey) {
    startTransition(() => setPeriod(next));
    if (next === "custom") {
      const end = customEnd || todayISO();
      const start = customStart || end;
      setCustomEnd(end);
      if (!customStart) setCustomStart(start);
      loadAnalysis({ period: "custom", start: customStart || start, end });
      return;
    }
    loadAnalysis({ period: next });
  }

  function changeCustomRange(start: string, end: string) {
    setCustomStart(start);
    setCustomEnd(end);
    startTransition(() => setPeriod("custom"));
    if (start && end) loadAnalysis({ period: "custom", start, end });
  }

  function changeMealSlot(slot: MealSlotFilter) {
    startTransition(() => setMealSlot(slot));
    loadAnalysis({ meal_slot: slot });
  }

  async function saveNotes() {
    if (!canMutate) return;
    setSavingNotes(true);
    try {
      const body: Record<string, string> = { notes: notesDraft };
      // Old customers (kitchen note never set) keep the kitchen showing the delivery
      // note until the vendor actually types a kitchen note.
      if (c?.kitchen_notes != null || kitchenNotesDraft.trim()) {
        body.kitchen_notes = kitchenNotesDraft.trim();
      }
      await api.patch(`/customers/${id}`, body);
      toast.success("Notes saved");
      load();
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || "Failed");
    } finally {
      setSavingNotes(false);
    }
  }

  if (!c) return <PageLoader testid="customer-detail-loader" />;

  const isPaused = (c.pauses || []).some((p: any) => p.start <= kitchenToday && kitchenToday <= p.end);
  const flatBilling = isFlatBillingMode(c.billing?.billing_mode);
  const isCycleBilling = c.billing?.billing_mode === "cycle_flat";
  const cycleAdjustments: any[] = Array.isArray(c.cycle_adjustments) ? c.cycle_adjustments : [];
  const k = insights?.kpis || {};
  const busyAnalysis = analysisLoading || isPending;
  const refreshingAnalysis = busyAnalysis && !!insights;

  return (
    <div className="flex flex-col gap-3 animate-fade-in-up">
      <div className="flex items-start justify-between gap-3">
        <div>
          <Link
            href="/provider/customers"
            data-testid="customer-back"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground mb-1"
          >
            <ArrowLeft size={14} /> Customers
          </Link>
          <h1 className="font-display font-black text-xl sm:text-2xl" data-testid="customer-detail-name">{c.name}</h1>
          <div className="mt-2 flex gap-1 flex-wrap">
            {c.pending_approval ? <span className="text-[10px] uppercase tracking-widest bg-amber-100 text-amber-900 px-2 py-0.5 rounded-full">Pending</span> : null}
            {c.rejected ? <span className="text-[10px] uppercase tracking-widest bg-red-100 text-red-900 px-2 py-0.5 rounded-full">Rejected</span> : null}
            {isPaused ? <span className="text-[10px] uppercase tracking-widest bg-sky-100 text-sky-900 px-2 py-0.5 rounded-full">Paused</span> : null}
            {!c.active ? <span className="text-[10px] uppercase tracking-widest bg-neutral-200 text-neutral-800 px-2 py-0.5 rounded-full">Inactive</span> : null}
          </div>
        </div>
        {showMoney ? (
          <div className="text-right shrink-0">
            <div className="label-overline">Outstanding</div>
            <div className={`font-display font-black text-2xl ${c.outstanding > 0 ? "text-primary" : ""}`}>{fmtCAD(c.outstanding || 0)}</div>
            {Number(c.opening_balance || 0) !== 0 ? (
              <div className="text-xs text-muted-foreground mt-0.5" data-testid="opening-balance-note">
                Includes opening balance of {fmtCAD(c.opening_balance)}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="text-right shrink-0">
            <div className="label-overline">Meal schedule</div>
            <div className="font-display font-black text-2xl">{customerSlotSummary(c)}</div>
          </div>
        )}
      </div>

      <div className="flex gap-1.5 overflow-x-auto pb-0.5 snap-x snap-mandatory sm:flex-wrap sm:overflow-visible [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {tabBtn(tab === "overview", "Overview", () => selectTab("overview"), "ctab-overview")}
        {tabBtn(tab === "analysis", "Analysis", () => selectTab("analysis"), "ctab-analysis")}
        {tabBtn(tab === "deliveries", "Deliveries", () => selectTab("deliveries"), "ctab-deliveries")}
        {tabBtn(tab === "payments", "Payment history", () => selectTab("payments"), "ctab-payments")}
        {tabBtn(tab === "pauses", "Pauses", () => selectTab("pauses"), "ctab-pauses")}
        {tabBtn(tab === "menu", "Menu choices", () => selectTab("menu"), "ctab-menu")}
        {tabBtn(tab === "notes", "Notes", () => selectTab("notes"), "ctab-notes")}
      </div>

      {tab === "overview" ? (
        <div className="card-tinted p-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div className="label-overline">Phone</div>
            <div className="text-sm">{c.phone || "—"}</div>
          </div>
          <div>
            <div className="label-overline">Email</div>
            <div className="text-sm break-all">{c.email || "—"}</div>
          </div>
          {canMutate ? (
            <div className="sm:col-span-2 rounded-xl border border-brand-border bg-white p-4 flex flex-col gap-3" data-testid="customer-reset-login-card">
              <div className="label-overline">Consumer login</div>
              {c.has_consumer_login ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Set a temporary password. On next login they must change it.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1.5">
                      <span className="text-xs text-muted-foreground">New password</span>
                      <input
                        data-testid="customer-reset-pw"
                        type="password"
                        minLength={6}
                        className="h-11 px-3 rounded-xl bg-brand-cream border border-brand-border outline-none focus:ring-2 focus:ring-primary/30"
                        value={resetPw}
                        onChange={(e) => setResetPw(e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1.5">
                      <span className="text-xs text-muted-foreground">Confirm</span>
                      <input
                        data-testid="customer-reset-pw-confirm"
                        type="password"
                        minLength={6}
                        className="h-11 px-3 rounded-xl bg-brand-cream border border-brand-border outline-none focus:ring-2 focus:ring-primary/30"
                        value={resetPwConfirm}
                        onChange={(e) => setResetPwConfirm(e.target.value)}
                      />
                    </label>
                  </div>
                  <button
                    type="button"
                    data-testid="customer-reset-pw-submit"
                    disabled={resetPwBusy}
                    onClick={handleResetLoginPassword}
                    className="pill-btn btn-primary h-11 w-full sm:w-auto cursor-pointer disabled:opacity-60"
                  >
                    {resetPwBusy ? "Saving…" : "Reset login password"}
                  </button>
                </>
              ) : (
                <p className="text-sm text-muted-foreground" data-testid="customer-no-login-hint">
                  No login yet. They can sign up at /consumer-signup with your kitchen code and this phone number.
                </p>
              )}
            </div>
          ) : null}
          <div>
            <div className="label-overline">Joining date</div>
            <div className="text-sm" data-testid="customer-joining-date">
              {(typeof c.joining_date === "string" && c.joining_date.slice(0, 10)) ||
                (typeof c.created_at === "string" && c.created_at.slice(0, 10)) ||
                "—"}
            </div>
          </div>
          <div className="sm:col-span-2">
            <div className="label-overline">Address</div>
            <div className="text-sm">
              {[c.address, c.apartment].filter(Boolean).join(", ")}
              {c.city || c.province || c.postal_code
                ? ` · ${[c.city, c.province, c.postal_code].filter(Boolean).join(", ")}`
                : ""}
            </div>
            {(c.lat != null && c.lng != null) || c.geocode_status ? (
              <div className="text-xs text-muted-foreground mt-1" data-testid="customer-latlng">
                {c.lat != null && c.lng != null
                  ? `${Number(c.lat).toFixed(5)}, ${Number(c.lng).toFixed(5)}`
                  : "—"}
                {" · "}
                {c.geocode_status || "pending"}
              </div>
            ) : null}
          </div>
          {showMoney && flatBilling ? (
            <div className="sm:col-span-2 rounded-xl border border-brand-border bg-white p-4 flex flex-col gap-2" data-testid="customer-monthly-billing-card">
              <div className="label-overline">
                {isCycleBilling ? "Day-cycle subscription" : "Monthly billing"}
              </div>
              <div className="font-medium" data-testid="customer-billing-policy-badge">
                {c.billing?.monthly_plan_name || c.current_month_billing?.plan_name || "Plan"}
                {" · "}
                {fmtCAD(c.billing?.monthly_fee ?? c.current_month_billing?.monthly_fee ?? 0)}
                {isCycleBilling
                  ? ` per ${c.billing?.cycle_days ?? "—"} plan days`
                  : c.billing?.policy_variant === "monthly_fixed"
                    ? " · Fixed"
                    : " · Adjustable"}
                {c.billing?.policy_source === "inherit"
                  ? " · Inherited"
                  : c.billing?.policy_source === "override"
                    ? " · Override"
                    : ""}
              </div>
              {isCycleBilling ? (
                <>
                  {c.current_cycle_billing ? (
                    <div className="text-sm text-muted-foreground" data-testid="customer-cycle-charge">
                      This cycle:{" "}
                      {fmtCAD(
                        c.current_cycle_billing.cycle_charge_after_tax ??
                          c.current_cycle_billing.cycle_charge_before_tax,
                      )}
                      {" · cycle #"}
                      {c.current_cycle_billing.cycle_index ?? 0}
                    </div>
                  ) : null}
                  <div className="text-sm text-muted-foreground" data-testid="customer-cycle-dates">
                    Next collection:{" "}
                    {c.current_cycle_billing?.renewal_date || c.billing?.cycle_period_end || "—"}
                    {c.billing?.cycle_period_start
                      ? ` · current cycle from ${c.billing.cycle_period_start}`
                      : ""}
                  </div>
                  {c.billing?.cycle_anchor_missing ? (
                    <div className="text-sm text-amber-600 font-medium">
                      No next payment collection date set — this customer will not renew until you
                      set one.
                    </div>
                  ) : null}
                  {cycleAdjustments.length ? (
                    <div className="pt-2 border-t border-brand-border/60" data-testid="customer-cycle-adjustments">
                      <div className="label-overline">Cycle adjustments</div>
                      <ul className="mt-1.5 flex flex-col gap-1">
                        {cycleAdjustments
                          .slice()
                          .reverse()
                          .slice(0, 5)
                          .map((a: any) => (
                            <li key={a.id} className="text-xs text-muted-foreground">
                              {String(a.at || "").slice(0, 10)} ·{" "}
                              {a.mode === "postpone"
                                ? `postponed ${a.days} plan day${a.days === 1 ? "" : "s"}`
                                : "re-dated"}{" "}
                              · {a.previous_due_date} → {a.new_due_date}
                              {a.reason ? ` · ${a.reason}` : ""}
                            </li>
                          ))}
                      </ul>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  {c.current_month_billing ? (
                    <div className="text-sm text-muted-foreground">
                      This month: {fmtCAD(c.current_month_billing.month_charge_after_tax ?? c.current_month_billing.month_charge_before_tax)}
                      {c.current_month_billing.tier_applied ? ` · ${String(c.current_month_billing.tier_applied).replace(/_/g, " ")}` : ""}
                    </div>
                  ) : null}
                  <div className="text-sm text-muted-foreground">
                    Collection day: {c.billing?.payment_collection_day ?? "—"}
                    {c.billing?.collection_due_date ? ` · Due ${c.billing.collection_due_date}` : ""}
                  </div>
                </>
              )}
            </div>
          ) : null}
          {showMoney ? (
            <div>
              <div className="label-overline">
                {flatBilling ? "Meal type (kitchen)" : "Meal type / price"}
              </div>
              <div className="font-medium" data-testid="customer-meal-type-price">
                Default: {(c.meal_type_id || "regular").replace(/^\w/, (ch: string) => ch.toUpperCase())}
                {" · "}
                {fmtCAD(c.meal_price)}{" "}
                <span className="text-sm text-muted-foreground font-normal">{customerSlotSummary(c)}</span>
                {c.slot_meal_types && Object.keys(c.slot_meal_types).length ? (
                  <div className="text-xs text-muted-foreground font-normal mt-0.5" data-testid="customer-slot-meal-types">
                    Custom types by day/slot
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
          <div>
            <div className="label-overline">Delivery sequence</div>
            <div className="font-medium font-mono">{c.delivery_sequence != null ? c.delivery_sequence : "—"}</div>
          </div>
          <div>
            <div className="label-overline">Assigned driver</div>
            <div className="text-sm">{c.driver_name || "Unassigned"}</div>
          </div>
          {canMutate && waEnabled ? (
            <label className="sm:col-span-2 flex items-center gap-3 min-h-[44px]" data-testid="whatsapp-opt-in-toggle">
              <input
                type="checkbox"
                checked={c.whatsapp_opt_in !== false}
                onChange={async (e) => {
                  const checked = e.target.checked;
                  try {
                    const { data } = await api.patch(`/customers/${id}`, { whatsapp_opt_in: checked });
                    setC((prev: any) => ({ ...prev, ...data, whatsapp_opt_in: checked }));
                    toast.success(checked ? "WhatsApp menu updates on" : "WhatsApp menu updates off");
                  } catch (err: any) {
                    toast.error(err?.response?.data?.detail || "Failed to update");
                  }
                }}
                className="h-5 w-5 rounded border-brand-border"
              />
              <span>
                <span className="font-medium text-sm">WhatsApp menu updates</span>
                <span className="block text-xs text-muted-foreground">Receive menu updates via MealHQ WhatsApp</span>
              </span>
            </label>
          ) : null}
          <div>
            <div className="label-overline">Meal category</div>
            <div className="text-sm font-medium" data-testid="customer-meal-slots">{customerSlotSummary(c)}</div>
          </div>
          <div>
            <div className="label-overline">Meal schedule</div>
            <div className="flex gap-0.5 mt-1 flex-wrap">
              {WEEKDAYS.map((d) => {
                const on = (c.delivery_days || []).includes(d.i);
                const qty = c.meal_schedule?.[String(d.i)] || (on ? 1 : 0);
                return (
                  <span
                    key={d.i}
                    className={`min-w-7 h-7 px-1 rounded-full text-[10px] font-medium inline-flex items-center justify-center ${
                      on ? "bg-primary text-primary-foreground" : "bg-brand-surface text-muted-foreground"
                    }`}
                    title={on ? `${d.s} ×${qty}` : d.s}
                  >
                    {d.s[0]}{on && qty > 1 ? qty : ""}
                  </span>
                );
              })}
            </div>
          </div>
          {c.reject_reason ? (
            <div className="sm:col-span-2">
              <div className="label-overline">Reject reason</div>
              <div className="text-sm">{c.reject_reason}</div>
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "analysis" ? (
        <div className="flex flex-col gap-3" data-testid="customer-analysis">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
            <div>
              <span className="label-overline">Customer health</span>
              <h2 className="font-display font-bold text-xl mt-1">Analysis</h2>
              <p className="text-sm text-muted-foreground mt-1">Period KPIs, trends, aging, and recent activity for this customer.</p>
            </div>
            <div className="flex flex-col sm:items-end gap-2">
              <PeriodToggle
                value={period}
                onChange={changePeriod}
                busy={busyAnalysis}
                customStart={customStart}
                customEnd={customEnd}
                onCustomRangeChange={changeCustomRange}
                mealSlot={mealSlot}
                onMealSlotChange={changeMealSlot}
              />
              {insights ? (
                <span className="text-xs text-muted-foreground" data-testid="customer-analysis-period">
                  {insights.period.start} to {insights.period.end}
                </span>
              ) : null}
            </div>
          </div>

          {busyAnalysis && !insights ? (
            <div className="flex flex-col gap-3" data-testid="customer-analysis-loading">
              <KpiSkeleton count={8} testid="customer-kpi-skeleton" className="md:grid-cols-2" />
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                <SectionSkeleton testid="customer-chart-skeleton-0" />
                <SectionSkeleton testid="customer-chart-skeleton-1" />
              </div>
            </div>
          ) : insights ? (
            <div className={refreshingAnalysis ? "opacity-80 transition-opacity" : ""}>
              {showMoney ? (
                <div className="animate-fade-in-up" style={stagger(0)}>
                  <HighlightsPanel highlights={insights.highlights} />
                </div>
              ) : null}
              <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 mt-4 animate-fade-in-up" style={stagger(1)}>
                {showMoney ? (
                  <>
                    <KpiCard testid="cust-kpi-collections" label="Collections" value={fmtCAD(k.collections_amount?.value || 0)} kpi={k.collections_amount} hint={`${k.collections_count?.value || 0} verified payments`} />
                    <KpiCard testid="cust-kpi-delivered-revenue" label="Delivered revenue" value={fmtCAD(k.delivered_revenue?.value || 0)} kpi={k.delivered_revenue} hint={`${k.delivered_count?.value || 0} delivered meals`} />
                    <KpiCard testid="cust-kpi-outstanding" label="Outstanding" value={fmtCAD(k.outstanding_total?.value || 0)} kpi={k.outstanding_total} hint="Current balance" inverseDelta />
                  </>
                ) : (
                  <KpiCard testid="cust-kpi-delivered-meals" label="Delivered meals" value={String(k.delivered_count?.value || 0)} kpi={k.delivered_count} hint="Meals marked delivered" />
                )}
                <KpiCard testid="cust-kpi-pending-payments" label="Pending payments" value={String(k.pending_payments_count?.value || 0)} kpi={k.pending_payments_count} hint="Awaiting approval" inverseDelta />
                <KpiCard testid="cust-kpi-delivery-rate" label="Delivery rate" value={percent(k.delivery_rate?.value)} kpi={k.delivery_rate} hint="Delivered vs missed" />
                <KpiCard testid="cust-kpi-miss-rate" label="Miss rate" value={percent(k.miss_rate?.value)} kpi={k.miss_rate} hint="Missed outcome share" inverseDelta />
                <KpiCard testid="cust-kpi-cancel-rate" label="Cancel rate" value={percent(k.cancel_rate?.value)} kpi={k.cancel_rate} hint="Cancelled share" inverseDelta />
                {showMoney ? (
                  <KpiCard testid="cust-kpi-collection-efficiency" label="Collection efficiency" value={percent(k.collection_efficiency?.value)} kpi={k.collection_efficiency} hint="Collections vs delivered value" />
                ) : null}
              </section>
              <section className="grid grid-cols-1 xl:grid-cols-2 gap-3 mt-3">
                <div className="animate-fade-in-up" style={stagger(2)}><DeliveryTrendChart data={insights.series} /></div>
                {showMoney ? (
                  <>
                    <div className="animate-fade-in-up" style={stagger(3)}><CollectionsChart data={insights.series} /></div>
                    <div className="animate-fade-in-up" style={stagger(4)}><AgingChart data={insights.ar_aging} /></div>
                  </>
                ) : null}
              </section>
            </div>
          ) : (
            <div className="card-tinted p-4 text-center text-sm text-muted-foreground">Analysis unavailable.</div>
          )}

          <div className="card-tinted overflow-hidden animate-fade-in-up" style={stagger(5)} data-testid="customer-payment-history-panel">
            <div className="px-4 py-3 border-b border-brand-border flex items-start justify-between gap-3">
              <div>
                <h3 className="font-display font-bold text-lg">Payment history</h3>
                <p className="text-xs text-muted-foreground">
                  {flatBilling
                    ? "Recent payments and renewal comments."
                    : "Recent payments and meals."}
                </p>
              </div>
              <button
                type="button"
                data-testid="customer-view-payment-history"
                onClick={() => selectTab("payments")}
                className="shrink-0 text-sm font-medium text-primary hover:underline cursor-pointer"
              >
                View all
              </button>
            </div>
            {busyAnalysis && timeline.length === 0 ? (
              <div className="p-4 space-y-3 animate-pulse">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-4 w-48 rounded bg-brand-surface" />
                ))}
              </div>
            ) : (
              <ul className="divide-y divide-brand-border">
                {timeline.filter((ev) =>
                  flatBilling
                    ? ev.type === "payment"
                    : ev.type === "payment" || ev.type === "delivery"
                ).length === 0 ? (
                  <li className="p-4 text-center text-sm text-muted-foreground">No payment history yet.</li>
                ) : (
                  timeline
                    .filter((ev) =>
                      flatBilling
                        ? ev.type === "payment"
                        : ev.type === "payment" || ev.type === "delivery"
                    )
                    .slice(0, 8)
                    .map((ev, idx) => (
                      <li key={`ph-${ev.type}-${ev.at}-${idx}`} className="p-4 flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-medium truncate">{ev.comment || timelineLabel(ev)}</div>
                          <div className="text-xs text-muted-foreground mt-0.5 truncate">{timelineDetail(ev, showMoney)}</div>
                        </div>
                        <div className="text-xs text-muted-foreground shrink-0">{ev.date || (ev.at || "").slice(0, 10) || "—"}</div>
                      </li>
                    ))
                )}
              </ul>
            )}
          </div>

          <div className="card-tinted overflow-hidden animate-fade-in-up" style={stagger(6)} data-testid="customer-timeline">
            <div className="px-4 py-3 border-b border-brand-border">
              <h3 className="font-display font-bold text-lg">Activity timeline</h3>
              <p className="text-xs text-muted-foreground">Deliveries, payments, pauses, and notes.</p>
            </div>
            {busyAnalysis && timeline.length === 0 ? (
              <div className="p-4 space-y-3 animate-pulse" data-testid="customer-timeline-skeleton">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex justify-between gap-3">
                    <div className="h-4 w-40 rounded bg-brand-surface" />
                    <div className="h-3 w-16 rounded bg-brand-surface" />
                  </div>
                ))}
              </div>
            ) : (
              <ul className="divide-y divide-brand-border">
                {timeline.length === 0 ? (
                  <li className="p-4 text-center text-sm text-muted-foreground">No activity yet.</li>
                ) : (
                  timeline.map((ev, idx) => (
                    <li key={`${ev.type}-${ev.at}-${idx}`} className="p-4 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium capitalize">{timelineLabel(ev)}</div>
                        {ev.type === "note" ? (
                          <ExpandableNotes
                            text={String(ev.data?.notes || "")}
                            title="Customer notes"
                            quoted={false}
                            testId={`customer-timeline-note-${idx}`}
                            className="mt-0.5"
                          />
                        ) : (
                          <div className="text-xs text-muted-foreground mt-0.5 truncate">
                            {timelineDetail(ev, showMoney)}
                          </div>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground shrink-0">{ev.date || (ev.at || "").slice(0, 10) || "—"}</div>
                    </li>
                  ))
                )}
              </ul>
            )}
            {timelineCursor ? (
              <TimelineLoadMore loading={timelineLoadingMore} onClick={loadMoreTimeline} testId="customer-timeline-load-more" />
            ) : null}
          </div>
        </div>
      ) : null}

      {tab === "deliveries" ? (
        <div className="flex flex-col gap-3">
          {canMutate ? (
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="customer-add-adjust"
                onClick={() => setExtraOpen(true)}
                className="pill-btn btn-secondary h-10 px-4 text-sm inline-flex items-center gap-1.5"
              >
                <Plus size={16} /> Adjust meal
              </button>
            </div>
          ) : null}
          <div className="card-tinted overflow-hidden">
            {deliveriesLoading && customerDeliveries.length === 0 ? (
              <InlineLoader testid="customer-deliveries-loading" />
            ) : (
              <ul className="divide-y divide-brand-border">
                {customerDeliveries.length === 0 ? (
                  <li className="p-4 text-center text-sm text-muted-foreground">No deliveries yet.</li>
                ) : (
                  customerDeliveries.map((d: any) => {
                    const badge = fmtExtraBadge(d);
                    const markedLabel = deliveryMarkedAtLabel(d);
                    const canCancelFutureOrToday =
                      canMutate
                      && (d.status || "pending") === "pending"
                      && String(d.delivery_date || "") >= kitchenToday;
                    return (
                      <li key={d.id} className="p-4 flex items-center gap-3" data-testid={`cust-del-row-${d.id}`}>
                        <div className="flex-1 min-w-0">
                          <div className="font-medium">{fmtDate(d.delivery_date)}</div>
                          <div className="text-xs text-muted-foreground">
                            {fmtMealCount(d)}
                            {badge ? (
                              <span className="ml-1.5 text-primary font-medium" data-testid={`cust-extra-badge-${d.id}`}>
                                {badge}
                              </span>
                            ) : null}
                          </div>
                          {markedLabel ? (
                            <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`cust-del-marked-at-${d.id}`}>
                              {markedLabel}
                            </div>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {d.delivery_image_url || d.has_delivery_image ? (
                            <DeliveryProofThumbButton delivery={d} onView={setViewingProof} compact />
                          ) : null}
                          <StatusPill status={d.status} />
                          {canCancelFutureOrToday ? (
                            <button
                              type="button"
                              data-testid={`cust-del-cancel-${d.id}`}
                              disabled={cancellingDeliveryId === d.id}
                              onClick={() => cancelCustomerDelivery(d.id)}
                              className="h-11 min-h-[44px] px-3 rounded-full border border-brand-border bg-white text-sm inline-flex items-center gap-1 cursor-pointer hover:bg-brand-surface disabled:opacity-50"
                              aria-label="Cancel delivery"
                            >
                              <Prohibit size={16} />
                              <span className="hidden sm:inline">Cancel</span>
                            </button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })
                )}
              </ul>
            )}
          </div>
          <CursorPaginationBar
            currentPage={deliveriesPaging.currentPage}
            totalPages={deliveriesPaging.totalPages}
            from={deliveriesPaging.from}
            to={deliveriesPaging.to}
            total={deliveriesPaging.total}
            pageSize={deliveriesPaging.pageSize}
            hasMore={deliveriesPaging.hasMore}
            loading={deliveriesLoading}
            onPrev={() => {
              const c = deliveriesPaging.goPrev();
              if (c !== undefined) fetchDeliveries({ cursor: c });
            }}
            onNext={() => {
              const c = deliveriesPaging.goNext();
              if (c !== undefined) fetchDeliveries({ cursor: c });
            }}
            onPageSizeChange={(size: AllowedPageSize) => deliveriesPaging.setPageSize(size)}
            testidPrefix="customer-deliveries-pagination"
          />
        </div>
      ) : null}

      {tab === "payments" ? (
        <div className="flex flex-col gap-3" data-testid="customer-payment-history">
          {canMutate ? (
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="record-payment-customer"
                onClick={() => setRecordOpen(true)}
                className="pill-btn btn-primary h-10 px-4 text-sm"
              >
                Record payment
              </button>
            </div>
          ) : null}
          {flatBilling && showMoney ? (
            <div className="card-tinted p-4 text-sm" data-testid="payment-history-monthly-summary">
              <div className="font-medium">
                {c.billing?.monthly_plan_name || (isCycleBilling ? "Day-cycle plan" : "Monthly plan")}
                {" · "}
                {fmtCAD(c.billing?.monthly_fee ?? 0)}
                {isCycleBilling
                  ? ` per ${c.billing?.cycle_days ?? "—"} plan days`
                  : c.billing?.policy_variant === "monthly_fixed"
                    ? " · Fixed"
                    : " · Adjustable"}
                {c.billing?.policy_source === "inherit"
                  ? " · Inherited"
                  : c.billing?.policy_source === "override"
                    ? " · Override"
                    : ""}
              </div>
              <div className="text-xs text-muted-foreground mt-1">
                {Number(c.outstanding) < 0 ? (
                  <>Credit on file: {fmtCAD(Math.abs(Number(c.outstanding)))}</>
                ) : (
                  <>Outstanding: {fmtCAD(c.outstanding || 0)}</>
                )}
                {c.current_cycle_billing?.renewal_date ||
                c.billing?.collection_due_date ||
                c.billing?.renewal_date
                  ? ` · Next renewal ${
                      c.current_cycle_billing?.renewal_date ||
                      c.billing?.renewal_date ||
                      c.billing?.collection_due_date
                    }`
                  : ""}
              </div>
            </div>
          ) : null}
          <div className="card-tinted overflow-hidden">
            <div className="px-4 py-3 border-b border-brand-border">
              <h3 className="font-display font-bold text-lg">Payment history</h3>
              <p className="text-xs text-muted-foreground">
                {flatBilling
                  ? "Payments with renewal / credit comments."
                  : "Payments and meal deliveries with operation comments."}
              </p>
            </div>
            {flatBilling ? (
              paymentsLoading && customerPayments.length === 0 ? (
                <InlineLoader testid="customer-payments-loading" />
              ) : (
                <ul className="divide-y divide-brand-border">
                  {customerPayments.length === 0 ? (
                    <li className="p-4 text-center text-sm text-muted-foreground">No payments yet.</li>
                  ) : (
                    customerPayments.map((p: any) => (
                      <li key={p.id} className="p-4 flex items-start gap-3" data-testid={`payment-history-row-${p.id}`}>
                        <div className="flex-1 min-w-0">
                          <div className="font-medium">{showMoney ? fmtCAD(p.amount) : (p.reference || "Payment")}</div>
                          <div className="text-xs text-muted-foreground mt-0.5">
                            {p.comment || (showMoney ? p.reference : fmtDate(p.submitted_at || p.verified_at))}
                          </div>
                          <div className="text-[10px] text-muted-foreground mt-1">
                            {fmtDate(p.submitted_at || p.verified_at)}
                          </div>
                        </div>
                        <StatusPill status={p.status} />
                      </li>
                    ))
                  )}
                </ul>
              )
            ) : (
              <ul className="divide-y divide-brand-border" data-testid="payment-history-ledger">
                {timeline.filter((ev) => ev.type === "payment" || ev.type === "delivery").length === 0 ? (
                  <li className="p-4 text-center text-sm text-muted-foreground">No payments or meals yet.</li>
                ) : (
                  timeline
                    .filter((ev) => ev.type === "payment" || ev.type === "delivery")
                    .map((ev, idx) => (
                      <li key={`${ev.type}-${ev.at}-${idx}`} className="p-4 flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-brand-surface text-muted-foreground">
                              {ev.type === "payment" ? "Payment" : "Meal"}
                            </span>
                            <span className="font-medium truncate">{ev.comment || timelineLabel(ev)}</span>
                          </div>
                          <div className="text-xs text-muted-foreground mt-0.5 truncate">{timelineDetail(ev, showMoney)}</div>
                        </div>
                        <div className="text-xs text-muted-foreground shrink-0">{ev.date || (ev.at || "").slice(0, 10) || "—"}</div>
                      </li>
                    ))
                )}
              </ul>
            )}
            {!flatBilling && timelineCursor ? (
              <TimelineLoadMore loading={timelineLoadingMore} onClick={loadMoreTimeline} testId="payment-history-load-more" />
            ) : null}
          </div>
          {flatBilling ? (
            <CursorPaginationBar
              currentPage={paymentsPaging.currentPage}
              totalPages={paymentsPaging.totalPages}
              from={paymentsPaging.from}
              to={paymentsPaging.to}
              total={paymentsPaging.total}
              pageSize={paymentsPaging.pageSize}
              hasMore={paymentsPaging.hasMore}
              loading={paymentsLoading}
              onPrev={() => {
                const cur = paymentsPaging.goPrev();
                if (cur !== undefined) fetchPayments({ cursor: cur });
              }}
              onNext={() => {
                const cur = paymentsPaging.goNext();
                if (cur !== undefined) fetchPayments({ cursor: cur });
              }}
              onPageSizeChange={(size: AllowedPageSize) => paymentsPaging.setPageSize(size)}
              testidPrefix="customer-payments-pagination"
            />
          ) : null}
          <RecordPaymentSheet
            open={recordOpen}
            onClose={() => setRecordOpen(false)}
            lockedCustomer={c ? { id: c.id, name: c.name } : null}
            onRecorded={() => {
              load();
              const c2 = paymentsPaging.currentPageIndex > 0 ? paymentsPaging.cursorHistory[paymentsPaging.currentPageIndex - 1] ?? null : null;
              fetchPayments({ cursor: c2 });
              reloadTimeline();
            }}
          />
        </div>
      ) : null}

      {tab === "pauses" ? (
        <div className="card-tinted overflow-hidden">
          <ul className="divide-y divide-brand-border">
            {(c.pauses || []).length === 0 ? (
              <li className="p-4 text-center text-sm text-muted-foreground">No pause windows.</li>
            ) : (
              (c.pauses || []).map((p: any, i: number) => (
                <li key={`${p.start}-${p.end}-${i}`} className="p-4 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium">{fmtDate(p.start)} → {fmtDate(p.end)}</div>
                    <div className="text-xs text-muted-foreground">{p.start} – {p.end}</div>
                  </div>
                  {p.start <= kitchenToday && kitchenToday <= p.end ? (
                    <span className="text-[10px] uppercase tracking-widest bg-sky-100 text-sky-900 px-2 py-0.5 rounded-full">Active</span>
                  ) : null}
                </li>
              ))
            )}
          </ul>
        </div>
      ) : null}

      {tab === "menu" ? (
        menuWeek?.enabled ? (
        <div className="card-tinted p-3 flex flex-col gap-3" data-testid="customer-menu-choices">
          <div className="flex items-center gap-2">
            <ForkKnife size={16} />
            <span className="font-display font-bold text-lg">Menu choices</span>
          </div>
          <MenuWeekPanel
            week={menuWeek}
            canEdit={canMutate}
            saving={savingChoices}
            onSave={canMutate ? saveMenuChoices : undefined}
            testid="customer-menu-week"
            helpText={`What ${c.name} gets each day. Their picks repeat every week until changed.`}
          />
        </div>
        ) : (
          <div className="card-tinted p-4 text-sm text-muted-foreground" data-testid="customer-menu-choices-empty">
            Menu choices are not enabled for this kitchen yet.
          </div>
        )
      ) : null}

      {tab === "notes" ? (
        <div className="card-tinted p-3 flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <PencilSimple size={16} />
            <span className="font-display font-bold text-lg">Notes</span>
          </div>
          <label className="flex flex-col gap-1.5">
            <span className="label-overline">Kitchen notes</span>
            <span className="text-xs text-muted-foreground">
              {c.kitchen_notes == null && notesDraft.trim() && !kitchenNotesDraft.trim()
                ? "Empty for now, so the Kitchen tab still shows the delivery instructions."
                : "Kitchen tab, kitchen PDF and labels only."}
            </span>
            <textarea
              data-testid="customer-kitchen-notes"
              value={kitchenNotesDraft}
              onChange={(e) => setKitchenNotesDraft(e.target.value)}
              readOnly={!canMutate}
              disabled={!canMutate}
              className="min-h-[90px] w-full px-4 py-3 rounded-xl bg-white border border-brand-border focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none transition-all disabled:opacity-80"
              placeholder="e.g. No nuts, less spicy, Jain"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="label-overline">Delivery instructions</span>
            <span className="text-xs text-muted-foreground">Driver route view, route PDF and Deliveries.</span>
            <textarea
              data-testid="customer-notes"
              value={notesDraft}
              onChange={(e) => setNotesDraft(e.target.value)}
              readOnly={!canMutate}
              disabled={!canMutate}
              className="min-h-[90px] w-full px-4 py-3 rounded-xl bg-white border border-brand-border focus:ring-2 focus:ring-primary/30 focus:border-primary outline-none transition-all disabled:opacity-80"
              placeholder="e.g. Leave at front door, buzz 2404"
            />
          </label>
          {canMutate ? (
            <button
              data-testid="customer-notes-save"
              disabled={savingNotes}
              onClick={saveNotes}
              className="pill-btn btn-primary self-end disabled:opacity-60 cursor-pointer"
            >
              {savingNotes ? "Saving…" : "Save notes"}
            </button>
          ) : null}
        </div>
      ) : null}

      <DeliveryProofSheet delivery={viewingProof} onClose={() => setViewingProof(null)} />

      <ExtraMealsSheet
        open={extraOpen}
        onClose={() => setExtraOpen(false)}
        onConfirm={confirmAdjust}
        title={`Adjust meal for ${c.name}`}
        defaultDate={todayISO()}
        showDate
        mealPrice={showMoney ? Number(c.meal_price) || 0 : undefined}
        mealTypes={mealTypes}
        defaultMealTypeId={c.meal_type_id || "regular"}
        defaultMealSlot={
          Array.isArray(c.meal_slots) && c.meal_slots.length === 1 ? c.meal_slots[0] : null
        }
        allowPriceOverride={showMoney}
        customerId={c.id}
        customerName={c.name}
        busy={extraBusy}
        confirmTestId="customer-adjust-confirm"
      />
    </div>
  );
}
