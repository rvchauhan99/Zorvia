# MealHQ frontends — Functional (FE-safe)

**Last updated:** 2026-11-27  
**Canonical product SoT:** sibling [`mealhq-api/docs/FUNCTIONAL.md`](../../mealhq-api/docs/FUNCTIONAL.md)  
**When this file and the API FUNCTIONAL disagree, the API file wins.**

This doc covers UI journeys, FE billing gates, and FE-only constraints. Deep billing engines, collections, and API contracts live in mealhq-api.

---

## 1. Surfaces

| App | Port | Audience |
|-----|------|----------|
| `frontend/` | 3000 | Provider kitchen + consumer portal |
| `admin-frontend/` | 3001 | Platform operators (`/api/platform/*`) |

Brand: **MealHQ**. Tenancy: one provider = one tenant (`tenant_id = provider_id`).

## 2. Personas (UI)

- **Provider admin / driver / viewer** — staff roles on provider users (see API FUNCTIONAL for mutate matrix)
- **Consumer** — deliveries, cancel cutoff, Interac payments, balance
- **Platform operator** — tenants (including deactivate/activate kill-switch), SaaS payments, reports in admin-frontend

## 3. Billing UI gates (non-negotiable)

Variants: `per_meal`, `monthly_adjustable`, `monthly_fixed`, `cycle_fixed`.

- Day-cycle uses `billing_mode = cycle_flat` and per-customer `cycle_anchor_date` (not day-of-month alone).
- Gate **flat-billing UI** on both `monthly_flat` and `cycle_flat` (not `monthly_flat` alone).
- Kitchen guides: [DAY_CYCLE_ONBOARDING.md](./DAY_CYCLE_ONBOARDING.md)

Detail: API `CYCLE_SUBSCRIPTION.md` / `MONTHLY_BILLING.md`.

## 4. FE constraints

- Preserve existing `data-testid` attributes
- Prefer TypeScript in `frontend/`
- Follow [design_guidelines.json](../design_guidelines.json)
- WhatsApp product UI gated by backend `WHATSAPP_FEATURES_ENABLED`
- Do **not** invent Phase 2: notification inbox UI, WhatsApp chat inbox
- Provider shell: prefer Shell-owned subscription + auth session; avoid idle `Link` prefetch/`_rsc` storms (`prefetch={false}` on More/CTAs) so dashboard loads stay lean
- **Images are never in list payloads.** Lists carry `has_delivery_image` / `has_screenshot`; show a View action only when true and fetch the file on open (`DeliveryProofViewer`, `PaymentScreenshotViewer` → `GET /payments/{id}/screenshot`). Do not read `screenshot_url` / `delivery_image_url` from list rows
- **Customer 360 timeline** is paged (`page_size`+`cursor`, newest 50 first) with **Load more** (`customer-timeline-load-more`, `payment-history-load-more`); never slice a full fetch
- **Customer lists** use the `page_size`+`cursor` envelope (or `limit` for pickers). Bare `GET /customers` is legacy, capped at 500 with `X-Result-Truncated`
- Image upload can return **503** “Image storage unavailable, try again” — surface the API message; never retry by sending base64

## 5. Route planning UI

Screen: `/provider/route-planning` — **full-bleed Routes workspace** (Leaflet map + side rail). Visual system: [Figma — MealHQ Route planning workspace](https://www.figma.com/design/hPOhVI0bcgtWUSaxnbz14a) (not legacy `design_guidelines.json`).

- Top bar: meal slot · date · city (**filter only**) · **Export CSV** (all pools) · Optimize · Open in Maps  
- **Mobile / tablet (`<lg`):** two-row top bar (Back · L/D · **More** · **Optimize** always visible; city full-width on row 2); map-first **snap sheet** (`peek` · `half` · `expanded` = **100% of map workspace** under the header); drag handle + dots (`route-mobile-snap-*`); map marker / highlight bumps to half; **More** holds date, Export, Maps, Bulk by sequence; selection dock owns bottom **safe-area**; filter chips horizontal-scroll; **drag-to-reorder off** on narrow (use Optimize / Move / Assign by sequence); desktop (`lg+`) keeps DnD  
- Desktop (`lg+`): fixed 360px left rail unchanged  
- Left rail (only scroll): Unassigned first → driver pools; compact stop rows with name + **phone** (`wa.me`); pool header shows **Start: Kitchen** / **Start: {customer}** (+ optional End; default NA); pool **View** → `/provider/route-planning/driver/{id}` (map + km/min + CSV/**Print** with Type + Qty)  
- Driver detail mobile: map ~36–40vh + list below; header respects safe-area  
- Driver **Print**: downloads route PDF + opens **driver** WhatsApp (Settings → Team phone) to attach the PDF; customer phones in the PDF/list open **customer** chat  
- **Driver My route** (`/provider/my-route`, drivers only): mobile-first view-only tour for **kitchen today** with Lunch/Dinner toggle; map ~40vh + ordered stops (phone `wa.me`, type×qty, notes, Open in Maps); sticky **Navigate next** (highlights next pending stop on map/list) + PDF + **Tour**; Tour opens a parts sheet of Google Maps directions links (one part when short; multiple connected ≈10-stop parts when over Maps URL waypoint limits); in-app Leaflet still shows all stops; no optimize/assign/reorder; API `GET /route-planning/my-route` self-scopes the pool  
- **Deliveries** (`/provider/deliveries`, admin + driver): status chips, search, driver, slot, meal type, and city. Selecting a status chip loads that status (the chip count stays visible while the list loads). A proof photo is a View action on that stop, loaded when opened. Change on a combobox opens the list and keeps the current value until a new option is picked. Each stop shows phone (`wa.me`), meal type, qty, slot, address, **delivery instructions** (`customer_notes`)  
- **Kitchen** pack list + Print PDF: market-style larger fonts; name, phone (`wa.me` in UI), **kitchen notes** (falls back to delivery instructions when kitchen note unset)  
- Customer 360 / add-edit: separate **Kitchen notes** and **Delivery instructions** fields (`data-testid` `customer-kitchen-notes` / `customer-notes`); CSV import accepts both columns (aliases supported on API)  
- Customers CRM free-text search includes street address / apartment  
- Settings → Team: optional staff **phone** (create + blur-save on drivers) for Print→driver WhatsApp; **Remove** soft-deletes staff — drivers pick Unassigned / transfer to existing / create new driver & transfer before removal
- Map: OSRM road polylines via `POST /route-planning/route-geometry` (distance/duration when available; straight-leg fallback); origin = each pool’s effective start (+ end when set); paused-on-date customers omitted (CRM pause is window-only day-ops — history, payments, and outstanding stay unchanged)  
- Selection dock: Assign / **To Unassigned** / By sequence (empty SearchableSelect shows “Unassigned pool”)  
- **Assign by sequence** sheet: defaults source to the largest non-empty pool; range rows are stacked cards (From/To + full-width driver) so the picker is not clipped  
- **Set as start / Set as end**: stop ⋯ → StartSheet / EndSheet → Temporary / Default (end Clear = NA) → quiet Optimize **that pool only**  
- **Optimize sheet** (Figma): scope = This city / All cities / Unassigned pool / **Full rebalance (auto-assign)** / Selected drivers; every run requires a confirm step; Full rebalance needs an ack checkbox; tours use **per-pool starts** (kitchen by default); Full rebalance unassigns all → kitchen day-build → even-split → per-driver reopt from each pool start  
- **Best fit**: Unassigned ⋯ **Best fit** (one stop) or header **Best fit all** → confirm → `POST /route-planning/auto-place` (cheapest driver gap vs pool start, sequential)  
- Day-build: Unassign all → Optimize Unassigned → Bulk ranges → Optimize drivers **or** one-click **Full rebalance**  
- API/routing contract (full logic + infra): sibling mealhq-api [`docs/ROUTE_PLANNING.md`](../../mealhq-api/docs/ROUTE_PLANNING.md)

New-customer / edit wizard (`/provider/customers/new`, `/provider/customers/[id]/edit`): five steps (Contact → Address → Schedule → Route → Review). On phone (`<sm`), navigation is the sticky bottom Back + Next/Save bar only (in-card Continue hidden); Review is single-column; meal type lines stack full-width.

New-customer **Route** step (`/provider/customers/new`): after a confirmed address, shows up to **3 suggested driver+stop** cards from `POST /route-planning/suggest-placements` (cheapest haversine insert). Tapping a card fills Assigned driver + sequence; manual SearchableSelect remains the override. Assignments stay manual — suggestions are assistive only.

## 6. Related FE docs

- [CONSUMER_ACCOUNT.md](./CONSUMER_ACCOUNT.md)
- [SEO.md](./SEO.md)
- [DEPLOY_VERCEL.md](./DEPLOY_VERCEL.md)
- [INDEX.md](./INDEX.md)
