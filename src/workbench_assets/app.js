(function () {
  "use strict";

  const state = {
    activeView: "overview",
    dealPack: null,
    report: null,
    selectedDocName: null,
    selectedFindingId: null,
    filters: {
      search: "",
      outcome: "all",
      severity: "all",
      doc: "all",
    },
  };

  const els = {
    modeSelect: document.getElementById("modeSelect"),
    modeBannerText: document.getElementById("modeBannerText"),
    auditTimestamp: document.getElementById("auditTimestamp"),
    alertBanner: document.getElementById("alertBanner"),
    runAuditBtn: document.getElementById("runAuditBtn"),
    runAuditLabel: document.getElementById("runAuditLabel"),
    exportJsonBtn: document.getElementById("exportJsonBtn"),
    exportHtmlBtn: document.getElementById("exportHtmlBtn"),
    reportExportJson: document.getElementById("reportExportJson"),
    reportExportHtml: document.getElementById("reportExportHtml"),
    auditInstruction: document.getElementById("auditInstruction"),
    navTabs: Array.from(document.querySelectorAll(".nav-tab")),
    viewPanels: Array.from(document.querySelectorAll(".view-panel")),
    navCountDocs: document.getElementById("navCountDocs"),
    navCountFindings: document.getElementById("navCountFindings"),
    overviewTxName: document.getElementById("overviewTxName"),
    overviewTxStatus: document.getElementById("overviewTxStatus"),
    kpiDocs: document.getElementById("kpiDocs"),
    kpiAttention: document.getElementById("kpiAttention"),
    kpiSupported: document.getElementById("kpiSupported"),
    kpiDiscrepancies: document.getElementById("kpiDiscrepancies"),
    kpiUnresolved: document.getElementById("kpiUnresolved"),
    activityFeed: document.getElementById("activityFeed"),
    overviewFindingsPreview: document.getElementById("overviewFindingsPreview"),
    documentsTableBody: document.getElementById("documentsTableBody"),
    docDetailBody: document.getElementById("docDetailBody"),
    findingSearch: document.getElementById("findingSearch"),
    outcomeFilter: document.getElementById("outcomeFilter"),
    severityFilter: document.getElementById("severityFilter"),
    docFilter: document.getElementById("docFilter"),
    findingsTableBody: document.getElementById("findingsTableBody"),
    evidenceSelect: document.getElementById("evidenceSelect"),
    prevEvidenceBtn: document.getElementById("prevEvidenceBtn"),
    nextEvidenceBtn: document.getElementById("nextEvidenceBtn"),
    evidenceReviewBody: document.getElementById("evidenceReviewBody"),
    auditReportBody: document.getElementById("auditReportBody"),
  };

  function esc(val) {
    return String(val == null ? "" : val).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function showAlert(kind, message) {
    if (!message) {
      els.alertBanner.style.display = "none";
      els.alertBanner.textContent = "";
      return;
    }
    els.alertBanner.className = "alert-banner " + (kind === "error" ? "alert-error" : "alert-success");
    els.alertBanner.textContent = message;
    els.alertBanner.style.display = "block";
  }

  function switchView(viewName) {
    state.activeView = viewName;
    els.navTabs.forEach(function (tab) {
      const active = tab.getAttribute("data-view") === viewName;
      tab.setAttribute("aria-selected", active ? "true" : "false");
    });
    els.viewPanels.forEach(function (panel) {
      panel.classList.toggle("active", panel.id === "panel-" + viewName);
    });
  }

  function translateFinding(f) {
    const det = String(f.deterministic_status || "");
    const sem = String(f.semantic_status || "");
    const kind = String(f.kind || "comparison");

    let categoryLabel = "Cross-Document Check";
    if (kind === "calculation") categoryLabel = "Arithmetic Check";
    else if (kind === "contradiction") categoryLabel = "Term Contradiction";
    else if (kind === "comparison") categoryLabel = "Term Comparison";

    let outcomeKey = "review";
    let outcomeLabel = "Needs Human Review";
    let outcomeBadge = "badge-warn";
    let severityKey = "warning";
    let severityLabel = "Review";
    let severityBadge = "badge-warn";
    let semanticNote = "Needs human review";
    let reviewerAction = "Inspect source excerpts";
    let practicalExplanation = "";

    if (det === "det_rejected_attribution") {
      outcomeKey = "rejected";
      outcomeLabel = "Claim Rejected";
      outcomeBadge = "badge-bad";
      severityKey = "critical";
      severityLabel = "Critical";
      severityBadge = "badge-bad";
      semanticNote = "Rejected before semantic review";
      reviewerAction = "Verify correct source values";
      practicalExplanation = "The generated claim attributes figures to the wrong source documents. Rely on the actual source excerpts below rather than the claim wording.";
    } else if (det === "det_rejected_arithmetic") {
      outcomeKey = "rejected";
      outcomeLabel = "Claim Rejected";
      outcomeBadge = "badge-bad";
      severityKey = "critical";
      severityLabel = "Critical";
      severityBadge = "badge-bad";
      semanticNote = "Rejected before semantic review";
      reviewerAction = "Recalculate from source terms";
      practicalExplanation = "The arithmetic stated in this claim does not match the underlying source figures.";
    } else if (det === "det_rejected_invalid_refs" || det === "det_rejected_missing_evidence") {
      outcomeKey = "rejected";
      outcomeLabel = "Claim Rejected";
      outcomeBadge = "badge-bad";
      severityKey = "critical";
      severityLabel = "Critical";
      severityBadge = "badge-bad";
      semanticNote = "Rejected before semantic review";
      reviewerAction = "Locate missing documentation";
      practicalExplanation = "This claim cites figures or references that are not supported by the available source excerpts.";
    } else if (det === "det_discrepancy") {
      outcomeKey = "discrepancy";
      outcomeLabel = "Discrepancy Detected";
      outcomeBadge = "badge-disc";
      severityKey = kind === "contradiction" ? "critical" : "warning";
      severityLabel = kind === "contradiction" ? "Critical" : "Discrepancy";
      severityBadge = kind === "contradiction" ? "badge-bad" : "badge-disc";
      semanticNote = sem === "verified" ? "Confirmed discrepancy" : (sem === "pending_live_llm" ? "Semantic confirmation pending" : "Needs human review");
      reviewerAction = "Reconcile across deal documents";
      practicalExplanation = kind === "contradiction"
        ? "Cited documents report conflicting signs or opposing financial terms that require legal and financial reconciliation before closing."
        : "Cited documents report different numerical amounts for this term. Even where the arithmetic delta is computed accurately, the underlying figures do not agree.";
    } else if (det === "det_ambiguous") {
      outcomeKey = "review";
      outcomeLabel = "Needs Human Review";
      outcomeBadge = "badge-warn";
      severityKey = "warning";
      severityLabel = "Review";
      severityBadge = "badge-warn";
      semanticNote = sem === "pending_live_llm" ? "Semantic confirmation pending" : "Needs human review";
      reviewerAction = "Confirm unit & obligation scope";
      practicalExplanation = "Figures use different time units or scopes (for example monthly vs. annual) and cannot be equated automatically without confirming contractual equivalence.";
    } else if (det === "det_validated" && f.status === "verified") {
      outcomeKey = "verified";
      outcomeLabel = "Verified";
      outcomeBadge = "badge-ok";
      severityKey = "info";
      severityLabel = "Verified";
      severityBadge = "badge-ok";
      semanticNote = "Source & semantic checks passed";
      reviewerAction = "No action required";
      practicalExplanation = "Source figures match across cited documents and semantic confirmation succeeded.";
    } else if (det === "det_validated") {
      outcomeKey = "supported";
      outcomeLabel = "Source Supported";
      outcomeBadge = "badge-ok";
      severityKey = "info";
      severityLabel = "Supported";
      severityBadge = "badge-ok";
      semanticNote = sem === "pending_live_llm" ? "Semantic confirmation pending" : "Needs human review";
      reviewerAction = "Confirm in live review or sign off";
      practicalExplanation = "Cited source figures match and arithmetic checks pass. Final AI semantic confirmation is pending in offline mode.";
    }

    const docs = [];
    (f.evidence_trace || []).forEach(function (tr) {
      if (tr.source_doc && docs.indexOf(tr.source_doc) === -1) {
        docs.push(tr.source_doc);
      }
    });

    return {
      raw: f,
      categoryLabel: categoryLabel,
      outcomeKey: outcomeKey,
      outcomeLabel: outcomeLabel,
      outcomeBadge: outcomeBadge,
      severityKey: severityKey,
      severityLabel: severityLabel,
      severityBadge: severityBadge,
      semanticNote: semanticNote,
      reviewerAction: reviewerAction,
      practicalExplanation: practicalExplanation,
      documentsInvolved: docs,
    };
  }

  function translateActivityMessage(ev) {
    const k = String(ev.kind || "");
    const cid = ev.detail && ev.detail.claim_id ? " (" + ev.detail.claim_id + ")" : "";
    if (k === "cross_doc_verify_passed" || k === "calc_verify_passed") {
      return "Deterministic source and arithmetic check completed" + cid;
    }
    if (k === "cross_doc_verify_failed") {
      return "Source attribution or value mismatch flagged" + cid;
    }
    if (k === "calc_verify_failed") {
      return "Arithmetic inconsistency flagged" + cid;
    }
    if (k === "cross_doc_verify_unresolved") {
      return "Item flagged for human review (unit or scope ambiguity)" + cid;
    }
    if (k === "cross_doc_invalid_refs" || k === "cross_doc_missing_evidence") {
      return "Claim rejected due to missing or ungrounded source evidence" + cid;
    }
    return "Audit check recorded" + cid;
  }

  function highlightFinancialValues(text) {
    const safe = esc(text || "");
    return safe.replace(/(-?\$[\d,]+(?:\.\d+)?(?:\s*\/\s*(?:month|year|annum))?|\(\$[\d,]+(?:\.\d+)?\)|-?\d+(?:\.\d+)?%)/gi, function (m) {
      return '<mark class="val-hl">' + m + "</mark>";
    });
  }

  function formatSourceValues(bySource) {
    if (!bySource || !Object.keys(bySource).length) {
      return '<span class="muted">No extracted values</span>';
    }
    return Object.entries(bySource).map(function (entry) {
      const doc = entry[0];
      const vals = entry[1] || [];
      return '<div><strong class="mono" style="font-size:12px;">' + esc(doc) + '</strong>: <span class="mono">' + esc(vals.join(", ") || "none") + "</span></div>";
    }).join("");
  }

  function renderOverview() {
    const docs = state.dealPack ? state.dealPack.documents : [];
    const txName = (state.dealPack && state.dealPack.transaction_name) || "Financial Deal Pack";
    els.overviewTxName.textContent = txName;

    if (!state.report) {
      els.kpiDocs.textContent = String(docs.length || 0);
      els.kpiAttention.textContent = "-";
      els.kpiSupported.textContent = "-";
      els.kpiDiscrepancies.textContent = "-";
      els.kpiUnresolved.textContent = "-";
      els.overviewTxStatus.textContent = "Documents ingested and ready. Run an audit to inspect cross-document findings.";
      els.activityFeed.innerHTML = '<div class="muted">Run an audit to view verification activity.</div>';
      els.overviewFindingsPreview.innerHTML = '<div class="muted">Run an audit to preview cross-document findings, document references, and review status.</div>';
      return;
    }

    const translated = state.report.findings.map(translateFinding);
    const rejectedCount = translated.filter(function (t) { return t.outcomeKey === "rejected"; }).length;
    const discCount = translated.filter(function (t) { return t.outcomeKey === "discrepancy"; }).length;
    const supportedCount = translated.filter(function (t) {
      return t.raw.deterministic_status === "det_validated" && (t.outcomeKey === "supported" || t.outcomeKey === "verified");
    }).length;

    els.kpiDocs.textContent = String(state.report.summary.total_sources);
    els.kpiAttention.textContent = String(rejectedCount + discCount);
    els.kpiSupported.textContent = String(supportedCount);
    els.kpiDiscrepancies.textContent = String(discCount);
    els.kpiUnresolved.textContent = String(state.report.summary.unresolved);

    const modeLabel = state.report.mode === "live_loop"
      ? "Live Document Extraction & AI Verification"
      : "Offline Deterministic Audit (Pre-Extracted Claims)";
    els.overviewTxStatus.textContent = "Audit completed (" + modeLabel + ") — " +
      state.report.summary.audited_findings + " cross-document checks evaluated.";

    const events = state.report.audit_events || [];
    if (!events.length) {
      els.activityFeed.innerHTML = '<div class="muted">No audit events recorded.</div>';
    } else {
      els.activityFeed.innerHTML = '<ul class="activity-list">' + events.slice(0, 7).map(function (ev) {
        return '<li class="activity-item"><span>' + esc(translateActivityMessage(ev)) + '</span><span class="badge badge-neutral">Step ' + esc(ev.iteration) + "</span></li>";
      }).join("") + "</ul>";
    }

    if (!translated.length) {
      els.overviewFindingsPreview.innerHTML = '<div class="muted">No cross-document findings recorded.</div>';
    } else {
      els.overviewFindingsPreview.innerHTML = '<table style="margin:0;"><thead><tr>' +
        '<th style="width:110px">Severity</th>' +
        '<th>Financial Claim</th>' +
        '<th style="width:210px">Document References</th>' +
        '<th style="width:170px">Review Status</th>' +
        '<th style="width:95px">Action</th>' +
        "</tr></thead><tbody>" +
        translated.map(function (tf) {
          const f = tf.raw;
          const docsList = tf.documentsInvolved.map(function (d) {
            return '<span class="mono" style="font-size:11.5px;display:block;">' + esc(d) + "</span>";
          }).join("");
          return "<tr>" +
            '<td><span class="badge ' + tf.severityBadge + '">' + esc(tf.severityLabel) + "</span></td>" +
            '<td><div style="font-weight:600;">' + esc(f.content) + "</div></td>" +
            "<td>" + (docsList || '<span class="muted">None</span>') + "</td>" +
            '<td><span class="badge ' + tf.outcomeBadge + '">' + esc(tf.outcomeLabel) + '</span><div class="muted" style="font-size:11.5px;margin-top:4px;">' + esc(tf.semanticNote) + "</div></td>" +
            '<td><button class="btn btn-secondary btn-sm" type="button" data-overview-inspect="' + esc(f.id) + '">Inspect</button></td>' +
            "</tr>";
        }).join("") +
        "</tbody></table>";

      els.overviewFindingsPreview.querySelectorAll("[data-overview-inspect]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          state.selectedFindingId = btn.getAttribute("data-overview-inspect");
          renderEvidenceReview();
          switchView("evidence");
        });
      });
    }
  }

  function renderDocuments() {
    const docs = state.dealPack ? state.dealPack.documents : [];
    els.navCountDocs.textContent = String(docs.length);

    if (!docs.length) {
      els.documentsTableBody.innerHTML = '<tr><td colspan="5" class="muted">No documents found in deal pack.</td></tr>';
      return;
    }

    const refCounts = {};
    if (state.report && state.report.findings) {
      state.report.findings.forEach(function (f) {
        const seen = {};
        (f.evidence_trace || []).forEach(function (tr) {
          if (tr.source_doc && !seen[tr.source_doc]) {
            seen[tr.source_doc] = true;
            refCounts[tr.source_doc] = (refCounts[tr.source_doc] || 0) + 1;
          }
        });
      });
    }

    const sourceStatusByName = {};
    if (state.report && state.report.sources) {
      state.report.sources.forEach(function (s) {
        sourceStatusByName[s.name] = s.read_status;
      });
    }

    if (!state.selectedDocName && docs.length) {
      state.selectedDocName = docs[0].name;
    }

    els.documentsTableBody.innerHTML = docs.map(function (d) {
      const selected = d.name === state.selectedDocName;
      const statusRaw = sourceStatusByName[d.name];
      const statusBadge = state.report
        ? '<span class="badge badge-ok">' + esc(statusRaw === "done" || !statusRaw ? "Processed" : "Reviewed") + "</span>"
        : '<span class="badge badge-neutral">Ready to audit</span>';
      const refs = state.report ? String(refCounts[d.name] || 0) + " findings" : "Pending";
      return '<tr class="clickable-row' + (selected ? " selected-row" : "") + '" data-doc="' + esc(d.name) + '" tabindex="0">' +
        '<td><strong class="mono" style="font-size:12.5px;">' + esc(d.name) + '</strong><div class="muted" style="font-size:11.5px;">' + esc(d.size_bytes) + " bytes</div></td>" +
        "<td>" + esc(d.doc_type || "Financial Document") + "</td>" +
        "<td>" + esc(d.version_or_date || "Not specified in header") + "</td>" +
        "<td>" + statusBadge + "</td>" +
        '<td class="mono">' + esc(refs) + "</td>" +
        "</tr>";
    }).join("");

    els.documentsTableBody.querySelectorAll("tr[data-doc]").forEach(function (row) {
      function selectDoc() {
        state.selectedDocName = row.getAttribute("data-doc");
        renderDocuments();
      }
      row.addEventListener("click", selectDoc);
      row.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectDoc();
        }
      });
    });

    const activeDoc = docs.find(function (d) { return d.name === state.selectedDocName; }) || docs[0];
    if (activeDoc) {
      const linked = state.report
        ? state.report.findings.filter(function (f) {
            return (f.evidence_trace || []).some(function (tr) { return tr.source_doc === activeDoc.name; });
          })
        : [];
      const linkedHtml = linked.length
        ? '<div style="margin-top:14px;"><h4 class="card-title">Referenced in Findings (' + linked.length + ')</h4>' +
          '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
          linked.map(function (f) {
            const tf = translateFinding(f);
            return '<button class="btn btn-secondary btn-sm" type="button" data-open-evidence="' + esc(f.id) + '">' +
              esc(f.id.toUpperCase()) + " · " + esc(tf.outcomeLabel) + "</button>";
          }).join("") + "</div></div>"
        : "";
      els.docDetailBody.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">' +
        '<div><strong class="mono">' + esc(activeDoc.name) + '</strong> · <span class="muted">' + esc(activeDoc.doc_type || "Document") + "</span></div>" +
        '<span class="badge badge-neutral">' + esc(activeDoc.version_or_date || "No header date/version") + "</span>" +
        "</div>" +
        '<pre class="doc-preview-pre">' + esc(activeDoc.text || activeDoc.preview || "") + "</pre>" +
        linkedHtml;

      els.docDetailBody.querySelectorAll("[data-open-evidence]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          state.selectedFindingId = btn.getAttribute("data-open-evidence");
          renderEvidenceReview();
          switchView("evidence");
        });
      });
    }
  }

  function populateDocFilter() {
    const docs = state.dealPack ? state.dealPack.documents : [];
    const current = els.docFilter.value || "all";
    els.docFilter.innerHTML = '<option value="all">All Documents</option>' + docs.map(function (d) {
      return '<option value="' + esc(d.name) + '">' + esc(d.name) + "</option>";
    }).join("");
    els.docFilter.value = current;
  }

  function renderFindings() {
    if (!state.report) {
      els.navCountFindings.textContent = "Not run";
      els.findingsTableBody.innerHTML = '<tr><td colspan="6" class="muted" style="padding:24px;text-align:center;">Run an audit to populate financial findings.</td></tr>';
      return;
    }

    const allTranslated = state.report.findings.map(translateFinding);
    els.navCountFindings.textContent = String(allTranslated.length);

    const q = state.filters.search.trim().toLowerCase();
    const filtered = allTranslated.filter(function (tf) {
      if (state.filters.outcome !== "all" && tf.outcomeKey !== state.filters.outcome) return false;
      if (state.filters.severity !== "all" && tf.severityKey !== state.filters.severity) return false;
      if (state.filters.doc !== "all" && tf.documentsInvolved.indexOf(state.filters.doc) === -1) return false;
      if (q) {
        const haystack = [
          tf.raw.id,
          tf.raw.content,
          tf.practicalExplanation,
          tf.outcomeLabel,
          tf.categoryLabel,
          tf.documentsInvolved.join(" "),
          (tf.raw.evidence_trace || []).map(function (t) { return t.evidence; }).join(" "),
        ].join(" ").toLowerCase();
        if (haystack.indexOf(q) === -1) return false;
      }
      return true;
    });

    if (!filtered.length) {
      els.findingsTableBody.innerHTML = '<tr><td colspan="6" class="muted" style="padding:24px;text-align:center;">No findings match the current search or filters.</td></tr>';
      return;
    }

    els.findingsTableBody.innerHTML = filtered.map(function (tf) {
      const f = tf.raw;
      const claimWarning = tf.outcomeKey === "rejected"
        ? '<div style="margin-bottom:4px;"><span class="badge badge-bad">Rejected Generated Claim</span></div>'
        : "";
      const docsHtml = tf.documentsInvolved.map(function (d) {
        return '<div class="mono" style="font-size:12px;">' + esc(d) + "</div>";
      }).join("");
      return "<tr>" +
        '<td><span class="badge ' + tf.severityBadge + '">' + esc(tf.severityLabel) + '</span><div class="muted" style="font-size:11.5px;margin-top:5px;">' + esc(tf.categoryLabel) + "</div></td>" +
        "<td>" + claimWarning + '<div style="font-weight:600;color:var(--ink);">' + esc(f.content) + '</div><div class="muted" style="font-size:12px;margin-top:4px;">' + esc(tf.practicalExplanation) + "</div></td>" +
        "<td>" + (docsHtml || '<span class="muted">None</span>') + "</td>" +
        "<td>" + formatSourceValues(f.by_source_values) + "</td>" +
        '<td><span class="badge ' + tf.outcomeBadge + '">' + esc(tf.outcomeLabel) + '</span><div class="muted" style="font-size:11.5px;margin-top:5px;">' + esc(tf.semanticNote) + "</div></td>" +
        '<td><button class="btn btn-secondary btn-sm" type="button" data-inspect-id="' + esc(f.id) + '">Inspect Evidence</button></td>' +
        "</tr>";
    }).join("");

    els.findingsTableBody.querySelectorAll("[data-inspect-id]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.selectedFindingId = btn.getAttribute("data-inspect-id");
        renderEvidenceReview();
        switchView("evidence");
      });
    });
  }

  function renderEvidenceReview() {
    if (!state.report || !state.report.findings.length) {
      els.evidenceSelect.innerHTML = '<option value="">No findings available</option>';
      els.evidenceSelect.disabled = true;
      els.prevEvidenceBtn.disabled = true;
      els.nextEvidenceBtn.disabled = true;
      els.evidenceReviewBody.innerHTML = '<div class="empty-state">Run an audit or select a finding to inspect side-by-side source evidence.</div>';
      return;
    }

    const findings = state.report.findings;
    if (!state.selectedFindingId || !findings.some(function (f) { return f.id === state.selectedFindingId; })) {
      state.selectedFindingId = findings[0].id;
    }

    els.evidenceSelect.disabled = false;
    els.evidenceSelect.innerHTML = findings.map(function (f, idx) {
      const tf = translateFinding(f);
      return '<option value="' + esc(f.id) + '">#' + (idx + 1) + " · " + esc(tf.outcomeLabel) + " — " + esc(f.content.slice(0, 68)) + "</option>";
    }).join("");
    els.evidenceSelect.value = state.selectedFindingId;

    const currentIdx = findings.findIndex(function (f) { return f.id === state.selectedFindingId; });
    els.prevEvidenceBtn.disabled = currentIdx <= 0;
    els.nextEvidenceBtn.disabled = currentIdx >= findings.length - 1;

    const f = findings[currentIdx];
    const tf = translateFinding(f);
    const isRejected = tf.outcomeKey === "rejected";

    const tracePanels = (f.evidence_trace || []).map(function (tr) {
      const refText = tr.source_section ? tr.source_section : "Section not specified in excerpt";
      return '<div class="source-panel">' +
        '<div class="source-panel-head">' +
        '<strong class="mono" style="font-size:12.5px;">' + esc(tr.source_doc || "Missing source document") + "</strong>" +
        '<span class="badge badge-neutral">' + esc(refText) + "</span>" +
        "</div>" +
        '<div class="source-panel-body">' +
        '<div class="muted" style="font-size:11.5px;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.04em;">Verbatim Source Excerpt</div>' +
        '<blockquote class="quote-block">' + highlightFinancialValues(tr.evidence || "(No verbatim excerpt available)") + "</blockquote>" +
        "</div>" +
        "</div>";
    }).join("");

    els.evidenceReviewBody.innerHTML =
      '<div class="claim-box' + (isRejected ? " rejected-claim" : "") + '">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">' +
      '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
      '<span class="badge ' + tf.outcomeBadge + '">' + esc(tf.outcomeLabel) + "</span>" +
      '<span class="badge badge-neutral">' + esc(tf.categoryLabel) + "</span>" +
      '<span class="badge badge-neutral">' + esc(tf.semanticNote) + "</span>" +
      "</div>" +
      '<span class="muted mono" style="font-size:12px;">Reviewer Action: ' + esc(tf.reviewerAction) + "</span>" +
      "</div>" +
      '<div class="muted" style="font-size:11.5px;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px;">' +
      (isRejected ? "Rejected Generated Claim (Do Not Rely On Wording)" : "Generated Financial Claim Under Review") +
      "</div>" +
      '<div style="font-size:16px;font-weight:700;color:var(--ink);margin-bottom:10px;">' + esc(f.content) + "</div>" +
      '<div style="padding:10px 12px;background:var(--surface-subtle);border:1px solid var(--border);border-radius:6px;font-size:13px;">' +
      "<strong>Why this finding was raised:</strong> " + esc(tf.practicalExplanation) +
      "</div>" +
      '<div style="margin-top:12px;"><strong>Actual Values Extracted from Source Documents:</strong><div style="margin-top:4px;">' + formatSourceValues(f.by_source_values) + "</div></div>" +
      "</div>" +
      '<h3 class="card-title" style="margin-top:18px;">Side-by-Side Source Evidence (' + (f.evidence_trace || []).length + " Excerpts)</h3>" +
      '<div class="evidence-grid">' + (tracePanels || '<div class="empty-state">No source excerpts linked to this finding.</div>') + "</div>";
  }

  function renderAuditReport() {
    if (!state.report) {
      els.auditReportBody.innerHTML = '<div class="empty-state">Run an audit to generate the executive financial verification report.</div>';
      return;
    }

    const translated = state.report.findings.map(translateFinding);
    const rejected = translated.filter(function (t) { return t.outcomeKey === "rejected"; });
    const discrepancies = translated.filter(function (t) { return t.outcomeKey === "discrepancy"; });
    const reviewItems = translated.filter(function (t) { return t.outcomeKey === "review"; });
    const supported = translated.filter(function (t) { return t.outcomeKey === "supported" || t.outcomeKey === "verified"; });
    const unresolvedDecisions = translated.filter(function (t) { return t.raw.status !== "verified" && t.outcomeKey !== "rejected"; });

    function renderGroup(title, items, emptyText) {
      if (!items.length) {
        return '<div class="card"><h3 class="card-title">' + esc(title) + '</h3><p class="muted" style="margin:0;">' + esc(emptyText) + "</p></div>";
      }
      return '<div class="card"><h3 class="card-title">' + esc(title) + " (" + items.length + ")</h3>" +
        items.map(function (tf) {
          const f = tf.raw;
          const refs = (f.evidence_trace || []).map(function (tr) {
            return '<span class="mono" style="font-size:12px;">' + esc(tr.source_doc) + (tr.source_section ? " (" + esc(tr.source_section) + ")" : "") + "</span>";
          }).join(" · ");
          return '<div style="padding:12px 0;border-bottom:1px solid var(--border);">' +
            '<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:4px;">' +
            '<span class="badge ' + tf.outcomeBadge + '">' + esc(tf.outcomeLabel) + "</span>" +
            '<span class="muted" style="font-size:12px;">' + esc(tf.semanticNote) + "</span>" +
            "</div>" +
            '<div style="font-weight:600;margin-bottom:4px;">' + esc(f.content) + "</div>" +
            '<div class="muted" style="font-size:12.5px;margin-bottom:6px;">' + esc(tf.practicalExplanation) + "</div>" +
            '<div style="font-size:12px;"><strong>Sources:</strong> ' + (refs || "None") + "</div>" +
            "</div>";
        }).join("") + "</div>";
    }

    const modeDesc = state.report.mode === "live_loop"
      ? "Live Document Extraction & AI Verification"
      : "Offline Deterministic Audit (Pre-Extracted Claims)";

    els.auditReportBody.innerHTML =
      '<div class="card">' +
      '<h3 class="card-title">Executive Summary</h3>' +
      '<p style="margin:0 0 10px;"><strong>Audit Scope:</strong> ' + esc(state.report.instruction) + "</p>" +
      '<p style="margin:0 0 10px;"><strong>Execution Mode:</strong> ' + esc(modeDesc) + "</p>" +
      '<p style="margin:0;">Across <strong>' + state.report.summary.total_sources + " transaction documents</strong>, " +
      "<strong>" + state.report.summary.audited_findings + " cross-document claims</strong> were evaluated: " +
      "<strong>" + rejected.length + "</strong> were rejected due to source attribution or arithmetic errors, " +
      "<strong>" + discrepancies.length + "</strong> surfaced genuine cross-document numerical or sign discrepancies, " +
      "<strong>" + reviewItems.length + "</strong> require human scope review, and " +
      "<strong>" + supported.length + "</strong> passed deterministic source consistency checks.</p>" +
      "</div>" +
      renderGroup("Claims Rejected (Attribution or Arithmetic Errors)", rejected, "No rejected claims.") +
      renderGroup("Cross-Document Discrepancies", discrepancies, "No cross-document discrepancies detected.") +
      renderGroup("Open Decisions & Items Requiring Human Review", unresolvedDecisions, "No open decisions remaining.") +
      renderGroup("Source-Supported & Verified Items", supported, "No source-supported items recorded.");
  }

  function renderAll() {
    renderOverview();
    renderDocuments();
    renderFindings();
    renderEvidenceReview();
    renderAuditReport();
  }

  async function loadDealPack() {
    try {
      const res = await fetch("/api/deal-pack");
      if (!res.ok) throw new Error("Failed to load deal pack documents.");
      state.dealPack = await res.json();
      populateDocFilter();
      renderDocuments();
      renderOverview();
    } catch (err) {
      showAlert("error", err.message);
    }
  }

  async function runAudit() {
    showAlert("", "");
    els.runAuditBtn.disabled = true;
    els.runAuditLabel.textContent = "Running Audit...";
    try {
      const res = await fetch("/api/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: els.modeSelect.value,
          instruction: els.auditInstruction.value,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Verification audit failed.");
      }
      state.report = data;
      state.selectedFindingId = data.findings && data.findings.length ? data.findings[0].id : null;
      els.auditTimestamp.textContent = "Completed " + new Date(data.generated_at).toLocaleTimeString();
      els.exportJsonBtn.hidden = false;
      els.exportHtmlBtn.hidden = false;
      els.reportExportJson.hidden = false;
      els.reportExportHtml.hidden = false;
      showAlert("success", "Audit complete: " + data.summary.audited_findings + " cross-document checks evaluated.");
      renderAll();
    } catch (err) {
      showAlert("error", err.message);
    } finally {
      els.runAuditBtn.disabled = false;
      els.runAuditLabel.textContent = "Run Audit";
    }
  }

  // Event wiring
  els.navTabs.forEach(function (tab, idx) {
    tab.addEventListener("click", function () {
      switchView(tab.getAttribute("data-view"));
    });
    tab.addEventListener("keydown", function (e) {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        const next = els.navTabs[(idx + 1) % els.navTabs.length];
        next.focus();
        switchView(next.getAttribute("data-view"));
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const prev = els.navTabs[(idx - 1 + els.navTabs.length) % els.navTabs.length];
        prev.focus();
        switchView(prev.getAttribute("data-view"));
      }
    });
  });

  document.querySelectorAll("[data-goto]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      switchView(btn.getAttribute("data-goto"));
    });
  });

  els.modeSelect.addEventListener("change", function () {
    if (els.modeSelect.value === "offline") {
      els.modeBannerText.innerHTML = "<strong>Offline Deterministic Audit:</strong> Ingests the bundled 4-document deal pack and runs deterministic numeric, sign, arithmetic, and attribution checks on pre-extracted claims. Semantic confirmation remains pending without Live AI mode.";
    } else {
      els.modeBannerText.innerHTML = "<strong>Live Document Extraction &amp; AI Verification:</strong> Executes full ingestion, AI claim extraction, cross-document analysis, and semantic verification (requires a configured Gemini API key).";
    }
  });

  els.runAuditBtn.addEventListener("click", runAudit);

  els.findingSearch.addEventListener("input", function () {
    state.filters.search = els.findingSearch.value;
    renderFindings();
  });
  els.outcomeFilter.addEventListener("change", function () {
    state.filters.outcome = els.outcomeFilter.value;
    renderFindings();
  });
  els.severityFilter.addEventListener("change", function () {
    state.filters.severity = els.severityFilter.value;
    renderFindings();
  });
  els.docFilter.addEventListener("change", function () {
    state.filters.doc = els.docFilter.value;
    renderFindings();
  });

  els.evidenceSelect.addEventListener("change", function () {
    state.selectedFindingId = els.evidenceSelect.value;
    renderEvidenceReview();
  });
  els.prevEvidenceBtn.addEventListener("click", function () {
    if (!state.report) return;
    const idx = state.report.findings.findIndex(function (f) { return f.id === state.selectedFindingId; });
    if (idx > 0) {
      state.selectedFindingId = state.report.findings[idx - 1].id;
      renderEvidenceReview();
    }
  });
  els.nextEvidenceBtn.addEventListener("click", function () {
    if (!state.report) return;
    const idx = state.report.findings.findIndex(function (f) { return f.id === state.selectedFindingId; });
    if (idx >= 0 && idx < state.report.findings.length - 1) {
      state.selectedFindingId = state.report.findings[idx + 1].id;
      renderEvidenceReview();
    }
  });

  loadDealPack();
})();
