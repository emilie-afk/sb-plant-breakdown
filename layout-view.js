// ============================================================
// layout-view.js
// Small page-layout helpers that keep the toolbar uncluttered:
//   * Filters toggle: the active filters are shown as removable chips, and
//     the Filters button says how many are on.
//   * Export / account menus close when someone clicks elsewhere.
//   * Actionable warnings from "Report details" stay visible above the
//     analysis while the rest of the technical notes stay collapsed.
// It changes no figure and reads no data; it only re-arranges what the
// other views already render.
// ============================================================
(function () {
  "use strict";

  var BARS = [
    { bar: "shopify-scopebar", prov: "sb-provenance", warn: "sb-warnings", tab: "shopify", period: "sb-period" },
    { bar: "vendors-scopebar", prov: "vn-provenance", warn: "vn-warnings", tab: "vendors", period: "vn-period" },
    { bar: "az-scopebar", prov: "az-provenance", warn: "az-warnings", tab: "amazon", period: "az-period" }
  ];
  function squash(t) { return String(t || "").replace(/[⚠•]/g, "").replace(/\s+/g, " ").trim(); }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // The label shown before a control: the nearest preceding <label>.
  function labelFor(ctrl) {
    var n = ctrl.previousElementSibling;
    while (n && n.tagName !== "LABEL") n = n.previousElementSibling;
    return n ? n.textContent.trim() : "";
  }

  // Active filters of one bar: selects not on their first (default) option,
  // and ticked checkboxes.
  function activeFilters(bar) {
    var body = bar.querySelector(".filters-body");
    if (!body) return [];
    var out = [];
    body.querySelectorAll("select").forEach(function (s) {
      if (!s.options.length || s.offsetParent === null && s.style.display === "none") return;
      if (s.selectedIndex > 0) {
        out.push({ ctrl: s, text: labelFor(s) + ": " + s.options[s.selectedIndex].text });
      }
    });
    body.querySelectorAll('input[type="checkbox"]').forEach(function (c) {
      if (c.checked) out.push({ ctrl: c, text: (c.parentNode.textContent || "").trim() || "On" });
    });
    return out;
  }

  function clearFilter(ctrl) {
    if (ctrl.type === "checkbox") ctrl.checked = false;
    else ctrl.selectedIndex = 0;
    ctrl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function renderChips() {
    BARS.forEach(function (b) {
      var bar = document.getElementById(b.bar);
      if (!bar) return;
      var chips = bar.querySelector(".chips");
      var count = bar.querySelector(".f-count");
      var act = activeFilters(bar);
      if (count) count.textContent = act.length ? "(" + act.length + ")" : "";
      if (!chips) return;
      chips.innerHTML = act.map(function (f, i) {
        return '<span class="chip">' + esc(f.text) + ' <button type="button" title="Remove this filter" aria-label="Remove ' +
          esc(f.text) + '" data-chip="' + i + '">×</button></span>';
      }).join("");
      chips.querySelectorAll("[data-chip]").forEach(function (btn) {
        btn.onclick = function () { clearFilter(act[+btn.getAttribute("data-chip")].ctrl); };
      });
    });
  }

  // Lines of the provenance notes that need attention: warnings, missing
  // months, figures that cannot be compared.
  var ATTENTION = /⚠|Not comparable|No report for|did not reconcile/;
  function liftWarnings() {
    BARS.forEach(function (b) {
      var prov = document.getElementById(b.prov), box = document.getElementById(b.warn);
      if (!prov || !box) return;
      var content = document.getElementById(b.tab + "-content");
      if (content && content.style.display === "none") { box.innerHTML = ""; return; }
      var notes = prov.querySelectorAll(".small");
      var keep = [];
      // A warning the period bar already shows is not repeated.
      var pb = document.getElementById(b.period);
      var shownAbove = pb ? squash(pb.textContent) : "";
      notes.forEach(function (n) {
        n.innerHTML.split(/<br\s*\/?>/i).forEach(function (part) {
          var text = part.replace(/<[^>]*>/g, "");
          if (ATTENTION.test(text) && shownAbove.indexOf(squash(text).slice(0, 60)) < 0) keep.push(part.replace(/^\s*•\s*/, "").replace(/^⚠\s*/, ""));
        });
      });
      box.innerHTML = keep.map(function (k) { return "<div>⚠ " + k + "</div>"; }).join("");
    });
  }

  function refresh() {
    try { renderChips(); liftWarnings(); } catch (e) { if (window.console) console.warn("layout-view:", e); }
  }

  // Keep chips and warnings in step with every render of the three tabs.
  var origRenderTab = window.renderTab;
  if (typeof origRenderTab === "function") {
    window.renderTab = function (source) {
      var r = origRenderTab.apply(this, arguments);
      refresh();
      return r;
    };
  }

  document.addEventListener("change", function (e) {
    if (e.target && e.target.closest && e.target.closest(".scopebar")) setTimeout(refresh, 0);
  });
  document.addEventListener("click", function (e) {
    // Reset buttons change several filters at once without a change event.
    if (e.target && /-reset$/.test(e.target.id || "")) setTimeout(refresh, 0);
    // Close any open menu the click was not inside; a menu item click closes its menu.
    document.querySelectorAll("details.menu[open]").forEach(function (d) {
      if (!d.contains(e.target) || (e.target.closest(".menu-body") && e.target.tagName === "BUTTON" &&
          e.target.id !== "sb-logout")) d.open = false;
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") document.querySelectorAll("details.menu[open]").forEach(function (d) { d.open = false; });
  });
  document.addEventListener("DOMContentLoaded", function () { setTimeout(refresh, 0); });

  window.SBLayout = { refresh: refresh, activeFilters: activeFilters };
})();
