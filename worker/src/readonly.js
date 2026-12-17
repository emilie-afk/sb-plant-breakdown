// ============================================================
// GET /api/readonly/v1[...] — read-only API for the management dashboard's server (contract v1; core: readonly-api.js)
//
// Its own credential (Authorization: Bearer READONLY_API_TOKEN, plus READONLY_API_TOKEN_NEXT during a rotation),
// switched on only by READONLY_API_ENABLED = "true". The read routes of index.js never accept it (its role has no
// permission there), and a bearer equal to two secrets grants nothing anywhere. GET only; no CORS.
//
// Serves what this Worker stores, read with the same store functions the app uses: saved product sales reports
// (active, or with history), their product rows, and import history. Product Revenue Breakdown owns product and
// vendor sales breakdowns; it does not own business revenue/orders (weekly reporting) or profit (Gross Profit).
// Withheld: source file names, importer and client labels, error text, content hashes and row `extra` data.
// ============================================================
import { createReadonlyApi, paginate, invalid, notFound, unavailable, encodeCursor } from "./readonly-api.js";
import * as store from "./store.js";

export const app = { id: "sb-plant-breakdown", name: "Product Revenue Breakdown", url: "https://sb-plant-breakdown.netlify.app/",
  notes: ["Report periods and figures as stored by the collector or manual upload; overlapping reports are never summed."] };
export const OTHER_SECRETS = ["DASHBOARD_SECRET", "INGEST_SECRET", "VIEWER_SECRET", "UPLOAD_SECRET", "SETTINGS_SECRET", "AUTH_SECRET", "REPORTING_SECRET", "REPORTING_SECRET_NEXT"];
const REPORT_ID = /^(shopify|amazon|market):[^:/?#\\\x00-\x1f]{1,120}:\d{4}-\d{2}-\d{2}:\d{4}-\d{2}-\d{2}:r\d{1,6}$/;
export const isReadonlyPath = (p) => p === "/api/readonly/v1" || p === "/api/readonly/v1/" || p.startsWith("/api/readonly/v1/");

const report = (r) => ({
  id: r.id, report_key: r.report_key, source: r.source, report_scope: r.report_scope,
  period: { from: r.period_start, to: r.period_end }, timezone: r.timezone ?? null, currency: r.currency ?? null,
  comparison: r.comparison_start ? { from: r.comparison_start, to: r.comparison_end, source: r.comparison_source ?? null } : null,
  revision: r.revision, status: r.status, superseded_by: r.superseded_by ?? null, completeness: r.completeness ?? null,
  row_count: r.row_count, has_product_id: !!r.has_product_id,
  totals: r.totals ?? null, prior_totals: r.priorTotals ?? null, included_totals: r.includedTotals ?? null, excluded_totals: r.excludedTotals ?? null,
  exclusion_labels: r.exclusionLabels ?? null,
  collected_at: r.collected_at ?? null, imported_at: r.imported_at ?? null, activated_at: r.activated_at ?? null, confirmed_at: r.confirmed_at ?? null,
});
// Vendor access also covers market sales-channel labels, which can name supplier stores.
// Otherwise market channels are generalised before they leave the Worker.
const includeVendor = (env) => String(env?.READONLY_API_INCLUDE_FIELDS || "").split(",").map((s) => s.trim()).includes("vendor");
const row = (x, withVendor, market) => ({ seq: x.seq, product_id: x.productId ?? null, asin: x.asin ?? null, sku: x.sku ?? null, title: x.title,
  ...(withVendor ? { vendor: x.vendor ?? null } : {}),
  product_type: x.productType ?? null,
  sales_channel: market && !withVendor && x.salesChannel ? "Market" : x.salesChannel ?? null,
  current: x.cur, prior: x.prior });
const run = (x) => ({ id: x.id, source: x.source, report_scope: x.report_scope ?? null, period: { from: x.period_start ?? null, to: x.period_end ?? null },
  started_at: x.started_at, finished_at: x.finished_at ?? null, outcome: x.outcome, error_code: x.error_code ?? null,
  row_count: x.row_count ?? null, report_id: x.report_id ?? null, revision: x.revision ?? null });
async function guarded(fn) { try { return await fn(); } catch (e) { if (e && e.status === 400) throw invalid("Invalid query."); throw unavailable("The report store could not be read."); } }

export const readonlyHandler = createReadonlyApi({
  app, otherSecrets: OTHER_SECRETS,
  datasets: {
    reports: {
      description: "Saved product sales reports (one per source, scope and period; active, or with history=1 also superseded revisions). Date filters select reports whose period overlaps.",
      pollMinutes: 360, cacheMs: 60_000,
      query: { params: { source: { values: ["shopify", "amazon", "market"] }, scope: { re: /^[a-z0-9_]{1,80}$/ }, history: { values: ["0", "1"] } }, dates: { maxDays: 1100 }, page: { default: 50, max: 200 } },
      list: async ({ env, query }) => {
        let rows = await guarded(() => store.listReports(env.DB, { source: query.filters.source || null, history: query.filters.history === "1" }));
        if (query.filters.scope) rows = rows.filter((r) => r.report_scope === query.filters.scope);
        if (query.from) rows = rows.filter((r) => r.period_end >= query.from && r.period_start <= query.to);
        const data = rows.map(report);
        const { page, pagination } = paginate(data, query);
        const updated = rows.map((r) => r.activated_at || r.imported_at).filter(Boolean).sort().pop() || null;
        return { data: page, pagination, data_updated_at: updated, status: page.length && page.some((r) => r.completeness && r.completeness !== "complete") ? "partial" : undefined,
          status_reasons: page.some((r) => r.completeness && r.completeness !== "complete") ? ["some_reports_not_complete"] : [] };
      },
      idRe: REPORT_ID,
      detail: async ({ env }, id) => {
        const all = await guarded(() => store.listReports(env.DB, { history: true }));
        const r = all.find((x) => x.id === id);
        if (!r) throw notFound();
        return { data: report(r), data_updated_at: r.activated_at || r.imported_at || null };
      },
    },
    "report-rows": {
      description: "Product rows of one saved report (report_id required), in stored order.",
      pollMinutes: 360, cacheMs: 60_000,
      query: { params: { report_id: { re: REPORT_ID } }, page: { default: 500, max: 2000 } },
      list: async ({ env, query }) => {
        const id = query.filters.report_id;
        if (!id) throw invalid("report_id is required.");
        const offset = query.cursor ? Number(query.cursor.o) : 0;
        if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) throw invalid("Invalid cursor.");
        const r = await guarded(() => store.reportRows(env.DB, id, { offset, limit: query.limit + 1 }));
        if (!r) throw notFound("No such report.");
        const more = r.rows.length > query.limit;
        const withVendor = includeVendor(env);
        const market = id.startsWith("market:");
        return { data: r.rows.slice(0, query.limit).map((x) => row(x, withVendor, market)), filters: { report_status: r.status },
          completeness: { fields_withheld: withVendor ? [] : ["vendor", ...(market ? ["sales_channel"] : [])] },
          pagination: { limit: query.limit, next_cursor: more ? encodeCursor({ o: offset + query.limit }) : null, has_more: more } };
      },
    },
    imports: {
      description: "Import history (collector and manual uploads), newest first; outcome and error code only.",
      pollMinutes: 60, cacheMs: 60_000,
      query: { params: { source: { values: ["shopify", "amazon", "market"] } }, page: { default: 50, max: 500 } },
      list: async ({ env, query }) => {
        const rows = await guarded(() => store.listRuns(env.DB, { source: query.filters.source || null, limit: 500 }));
        const { page, pagination } = paginate(rows.map(run), query);
        return { data: page, pagination, data_updated_at: rows[0]?.finished_at || rows[0]?.started_at || null };
      },
    },
  },
});
