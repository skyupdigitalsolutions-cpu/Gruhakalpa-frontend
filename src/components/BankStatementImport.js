/* eslint-disable */
import axios from "axios";
import React, { useMemo, useRef, useState } from "react";
import { toast } from "react-toastify";
import * as XLSX from "xlsx";

const API_BASE = process.env.REACT_APP_API_BASE || "http://localhost:3001";

const getToken = () =>
  localStorage.getItem("superAdminToken") || localStorage.getItem("adminToken");
const authHeaders = () => ({ Authorization: `Bearer ${getToken()}` });

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN")}`;

// Exactly the column headers of the society's Excel day book (24-25 / 25-26
// sheets). The importer also accepts common variants (e.g. "Description",
// "Credit", "Txn ID") and a blank header above the CREDIT column.
export const TEMPLATE_HEADERS = [
  "SL.No",
  "DATE",
  "DESCREPTION",
  "MODE OF PAYMENT",
  "HEAD OF ACCOUNT",
  "BANK",
  "CREDIT(CASH IN)",
  "DEBIT(CASH OUT)Bank",
  "CLOSING BALANCE",
  "Transaction ID's",
];

const csvEscape = (v) => {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const downloadBankStatementTemplate = () => {
  const csv = "﻿" + TEMPLATE_HEADERS.map(csvEscape).join(",") + "\r\n";
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "bank-statement-import-template.csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
};

// Sheet -> 2-D array of raw cell values. Read with raw:true so CSV text is never
// auto-converted (keeps dd-mm-yyyy dates and "000082" cheque numbers intact).
// XLSX dates arrive as Excel serial numbers; formula errors (#VALUE!) -> null.
// The server does all parsing/validation.
const sheetToGrid = (ws) => {
  if (!ws || !ws["!ref"]) return { grid: [], rowOffset: 0 };
  const range = XLSX.utils.decode_range(ws["!ref"]);
  const lastCol = Math.min(range.e.c, range.s.c + 29);
  const grid = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row = [];
    for (let c = range.s.c; c <= lastCol; c++) {
      const cell = ws[XLSX.utils.encode_cell({ r, c })];
      if (!cell || cell.t === "e" || cell.t === "z") row.push(null);
      else if (cell.t === "d")
        row.push(cell.v instanceof Date ? cell.v.toISOString().slice(0, 10) : String(cell.v));
      else row.push(cell.v);
    }
    grid.push(row);
  }
  // Drop trailing empty rows to keep the request small.
  while (grid.length && grid[grid.length - 1].every((v) => v === null || String(v).trim() === "")) {
    grid.pop();
  }
  return { grid, rowOffset: range.s.r };
};

const fmtDate = (ymd) => {
  if (!ymd) return "-";
  const [y, m, d] = String(ymd).slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
};

const STATUS_STYLES = {
  ok: "bg-green-100 text-green-700",
  duplicate: "bg-gray-200 text-gray-600",
  skipped: "bg-amber-100 text-amber-700",
  error: "bg-red-100 text-red-700",
};
const STATUS_LABELS = {
  ok: "Ready",
  duplicate: "Duplicate",
  skipped: "Skipped",
  error: "Error",
};

const MAX_PREVIEW_ROWS = 500;

export function BankStatementImport({
  isOpen,
  onClose,
  onImported,
  openingBalance,
  canAutoApplyOpening,
}) {
  const fileInputRef = useRef(null);
  const workbookRef = useRef(null);
  const gridRef = useRef(null);

  const [fileName, setFileName] = useState("");
  const [sheetNames, setSheetNames] = useState([]);
  const [sheetName, setSheetName] = useState("");
  const [preview, setPreview] = useState(null);
  const [fatal, setFatal] = useState("");
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");
  const [applyOpening, setApplyOpening] = useState(false);

  const reset = () => {
    workbookRef.current = null;
    gridRef.current = null;
    setFileName("");
    setSheetNames([]);
    setSheetName("");
    setPreview(null);
    setFatal("");
    setStatusFilter("all");
    setApplyOpening(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const close = () => {
    if (importing) return;
    reset();
    onClose();
  };

  const runPreview = async (wb, name) => {
    const { grid, rowOffset } = sheetToGrid(wb.Sheets[name]);
    gridRef.current = { grid, rowOffset };
    setPreview(null);
    setFatal("");
    setStatusFilter("all");
    if (grid.length < 2) {
      setFatal("This sheet has no data rows.");
      return;
    }
    setLoading(true);
    try {
      const res = await axios.post(
        `${API_BASE}/bankstatement/import`,
        { rows: grid, rowOffset, dryRun: true },
        { headers: authHeaders() },
      );
      const data = res.data?.data;
      setPreview(data);
      setApplyOpening(!!(data?.opening && canAutoApplyOpening));
    } catch (err) {
      console.error("Import preview failed:", err);
      const msg = err.response?.data?.message || "Could not read this file";
      setFatal(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!/\.(csv|xlsx|xls)$/i.test(file.name)) {
      toast.error("Please choose a .csv, .xlsx or .xls file");
      e.target.value = "";
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      toast.error("File is larger than 15 MB");
      e.target.value = "";
      return;
    }
    const isCsv = /\.csv$/i.test(file.name);
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        // CSV is decoded as UTF-8 text (with or without BOM) so "₹" and names
        // survive; Excel files are read as binary.
        const wb = isCsv
          ? XLSX.read(String(ev.target.result).replace(/^\uFEFF/, ""), {
              type: "string",
              raw: true,
              cellDates: false,
            })
          : XLSX.read(new Uint8Array(ev.target.result), {
              type: "array",
              raw: true,
              cellDates: false,
            });
        if (!wb.SheetNames.length) {
          toast.error("No sheets found in this file");
          return;
        }
        workbookRef.current = wb;
        setFileName(file.name);
        setSheetNames(wb.SheetNames);
        setSheetName(wb.SheetNames[0]);
        runPreview(wb, wb.SheetNames[0]);
      } catch (err) {
        console.error("File read error:", err);
        toast.error("Could not read this file");
      }
    };
    reader.onerror = () => toast.error("Could not read this file");
    if (isCsv) reader.readAsText(file, "utf-8");
    else reader.readAsArrayBuffer(file);
  };

  const handleSheetChange = (name) => {
    setSheetName(name);
    if (workbookRef.current) runPreview(workbookRef.current, name);
  };

  const handleImport = async () => {
    if (!preview || !gridRef.current) return;
    const s = preview.summary;
    const openingOnly = s.ready === 0 && applyOpening && preview.opening;
    if (s.ready === 0 && !openingOnly) {
      toast.error("No new rows to import");
      return;
    }
    const parts = [`Import ${s.ready} record${s.ready === 1 ? "" : "s"} from "${sheetName}"?`];
    if (s.errors) parts.push(`${s.errors} row(s) with errors will NOT be imported.`);
    if (s.duplicates) parts.push(`${s.duplicates} duplicate row(s) will be skipped.`);
    if (applyOpening && preview.opening) parts.push("The opening balance will also be replaced.");
    if (!window.confirm(parts.join("\n\n"))) return;

    setImporting(true);
    try {
      const { grid, rowOffset } = gridRef.current;
      const res = await axios.post(
        `${API_BASE}/bankstatement/import`,
        { rows: grid, rowOffset, dryRun: false, applyOpening: !!(applyOpening && preview.opening) },
        { headers: authHeaders() },
      );
      const d = res.data?.data || {};
      toast.success(
        `Imported ${d.inserted || 0} record${d.inserted === 1 ? "" : "s"}` +
          (d.openingApplied ? " and updated opening balance" : ""),
      );
      reset();
      onImported?.();
      onClose();
    } catch (err) {
      console.error("Import failed:", err);
      toast.error(err.response?.data?.message || "Import failed");
    } finally {
      setImporting(false);
    }
  };

  const counts = useMemo(() => {
    const c = { all: 0, ok: 0, warnings: 0, duplicate: 0, skipped: 0, error: 0 };
    (preview?.rows || []).forEach((r) => {
      c.all++;
      c[r.status] = (c[r.status] || 0) + 1;
      if (r.status === "ok" && r.warnings.length) c.warnings++;
    });
    return c;
  }, [preview]);

  const visibleRows = useMemo(() => {
    const rows = preview?.rows || [];
    if (statusFilter === "all") return rows;
    if (statusFilter === "warnings") return rows.filter((r) => r.status === "ok" && r.warnings.length);
    return rows.filter((r) => r.status === statusFilter);
  }, [preview, statusFilter]);

  if (!isOpen) return null;

  const s = preview?.summary;
  const openingBanks = preview?.opening ? Object.keys(preview.opening.balances) : [];
  const canImport =
    !!s && !loading && !importing && (s.ready > 0 || (applyOpening && preview?.opening));

  return (
    <div className="fixed inset-0 bg-black/40 flex items-start justify-center z-[100] overflow-y-auto py-8 px-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-[1350px]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <h2 className="text-xl font-semibold text-gray-800">Import Bank Statement (CSV / Excel)</h2>
          <button onClick={close} className="text-gray-400 hover:text-gray-600" disabled={importing}>
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* File picker + template */}
          <div className="flex flex-wrap items-end gap-4">
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                File (.csv, .xlsx)
              </label>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                onChange={handleFile}
                disabled={loading || importing}
                className="block text-sm text-gray-700 file:mr-3 file:px-4 file:py-2 file:rounded-lg file:border-0 file:bg-[#EF742C] file:text-white file:font-semibold hover:file:bg-[#d9631f] file:cursor-pointer"
              />
            </div>

            {sheetNames.length > 1 && (
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">Sheet</label>
                <select
                  value={sheetName}
                  onChange={(e) => handleSheetChange(e.target.value)}
                  disabled={loading || importing}
                  className="px-4 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#EF742C]"
                >
                  {sheetNames.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                </select>
              </div>
            )}

            <button
              onClick={downloadBankStatementTemplate}
              className="ml-auto flex items-center gap-2 px-4 py-2 border border-[#EF742C] text-[#EF742C] rounded-lg text-sm font-semibold hover:bg-orange-50"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5 5-5M12 15V3" />
              </svg>
              Download CSV Template
            </button>
          </div>

          {/* Format help (before a file is chosen) */}
          {!preview && !fatal && !loading && (
            <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 text-sm text-gray-600 space-y-2">
              <p className="font-semibold text-gray-700">Expected columns (same as the Excel day book):</p>
              <p className="font-mono text-xs bg-white border border-gray-200 rounded-lg p-2 overflow-x-auto whitespace-nowrap">
                {TEMPLATE_HEADERS.join("  |  ")}
              </p>
              <ul className="list-disc pl-5 space-y-1 text-xs">
                <li><b>DATE</b>: DD-MM-YYYY or DD/MM/YYYY (Excel date cells also work).</li>
                <li><b>BANK</b>: APEX Bank, HDFC Bank, BDCC BANK or Cash.</li>
                <li><b>MODE OF PAYMENT</b>: Online, Cash, Cheque, UPI, Netbanking, DD, NEFT/RTGS.</li>
                <li>Put the amount in <b>CREDIT</b> (money in) or <b>DEBIT</b> (money out), not both. Rows with no amount are still imported as ₹0.</li>
                <li><b>SL.No</b> and <b>CLOSING BALANCE</b> are not imported; serial numbers and balances are recalculated.</li>
                <li>An <b>OPENING BALANCE</b> row (with the bank rows under it) is detected and can be applied to the Opening Balance.</li>
                <li>For Excel files with several sheets (e.g. 24-25, 25-26), pick the sheet after choosing the file.</li>
              </ul>
            </div>
          )}

          {loading && <div className="p-6 text-center text-gray-500">Reading {fileName}…</div>}

          {fatal && !loading && (
            <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-sm">
              <p className="font-semibold mb-1">Could not import “{sheetName || fileName}”</p>
              <p>{fatal}</p>
            </div>
          )}

          {preview && !loading && (
            <>
              {/* Column mapping */}
              <div>
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
                  Column mapping (header row {preview.headerRow})
                </p>
                <div className="flex flex-wrap gap-2">
                  {preview.columns.map((c) => (
                    <span
                      key={c.field}
                      className={`text-xs px-2.5 py-1 rounded-full border ${
                        !c.column
                          ? "bg-gray-50 border-gray-200 text-gray-400 line-through"
                          : c.imported
                          ? "bg-green-50 border-green-200 text-green-700"
                          : "bg-gray-50 border-gray-200 text-gray-500"
                      }`}
                      title={c.column ? `File header: "${c.fileHeader || "(blank)"}"` : "Not found in file"}
                    >
                      {c.label} ← {c.column ? `col ${c.column}` : "not found"}
                      {c.column && !c.imported ? " (not imported)" : ""}
                    </span>
                  ))}
                </div>
              </div>

              {preview.warnings?.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 text-amber-800 rounded-xl p-3 text-sm space-y-1">
                  {preview.warnings.map((w, i) => (
                    <p key={i}>⚠ {w}</p>
                  ))}
                </div>
              )}

              {/* Summary */}
              <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                {[
                  { label: "Ready to import", value: s.ready, cls: "text-green-700" },
                  { label: "Duplicates (skip)", value: s.duplicates, cls: "text-gray-600" },
                  { label: "Skipped", value: s.skipped, cls: "text-amber-700" },
                  { label: "Errors", value: s.errors, cls: s.errors ? "text-red-600" : "text-gray-600" },
                  { label: "Total credit", value: inr(s.credit), cls: "text-green-700" },
                  { label: "Total debit", value: inr(s.debit), cls: "text-red-600" },
                ].map((c) => (
                  <div key={c.label} className="bg-gray-50 border border-gray-200 rounded-lg px-4 py-2">
                    <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">{c.label}</p>
                    <p className={`text-base font-bold ${c.cls}`}>{c.value}</p>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap gap-3 text-sm">
                {s.dateRange && (
                  <span className="px-3 py-1.5 bg-gray-50 border border-gray-200 rounded-lg text-gray-600">
                    Dates: {fmtDate(s.dateRange.from)} → {fmtDate(s.dateRange.to)} (read as{" "}
                    {preview.dateFormat === "MDY" ? "MM-DD-YYYY" : "DD-MM-YYYY"})
                  </span>
                )}
                {s.closingMatches === true && (
                  <span className="px-3 py-1.5 bg-green-50 border border-green-200 rounded-lg text-green-700">
                    ✓ Closing balance matches file: {inr(s.fileClosingBalance)}
                  </span>
                )}
                {s.closingMatches === false && (
                  <span className="px-3 py-1.5 bg-red-50 border border-red-200 rounded-lg text-red-700">
                    ✗ File closing balance {inr(s.fileClosingBalance)} ≠ computed {inr(s.computedClosingBalance)} (diff{" "}
                    {inr(Math.round((s.fileClosingBalance - s.computedClosingBalance) * 100) / 100)})
                  </span>
                )}
                {s.closingMatches === null && (
                  <span className="px-3 py-1.5 bg-gray-50 border border-gray-200 rounded-lg text-gray-500">
                    Closing balance not verified — the last row's CLOSING BALANCE is empty or a formula error. Computed:{" "}
                    {inr(s.computedClosingBalance)}
                  </span>
                )}
              </div>

              {/* Opening balance from file */}
              {preview.opening && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
                  <p className="text-sm font-semibold text-gray-800 mb-2">
                    Opening balance found in file
                    {preview.opening.date ? ` (as of ${fmtDate(preview.opening.date)})` : ""}
                  </p>
                  <div className="flex flex-wrap gap-3 text-sm mb-3">
                    {openingBanks.map((b) => (
                      <span key={b} className="px-3 py-1 bg-white border border-amber-200 rounded-lg">
                        <b>{b}</b>: {inr(preview.opening.balances[b])}
                        <span className="text-gray-400"> (current {inr(openingBalance?.[b])})</span>
                      </span>
                    ))}
                  </div>
                  <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyOpening}
                      onChange={(e) => setApplyOpening(e.target.checked)}
                      className="w-4 h-4 accent-[#EF742C]"
                    />
                    Also set these as the Opening Balance (replaces {openingBanks.join(", ")}; date set to{" "}
                    {fmtDate(preview.opening.date)})
                  </label>
                  <p className="text-xs text-gray-500 mt-1">
                    Tick this only for the FIRST year you import. For later years, leave it unticked — their opening
                    balance should come from the previous year's transactions.
                  </p>
                </div>
              )}

              {/* Status filter */}
              <div className="flex flex-wrap gap-2">
                {[
                  ["all", "All"],
                  ["ok", "Ready"],
                  ["warnings", "Ready with warnings"],
                  ["duplicate", "Duplicates"],
                  ["skipped", "Skipped"],
                  ["error", "Errors"],
                ].map(([k, label]) => (
                  <button
                    key={k}
                    onClick={() => setStatusFilter(k)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold border ${
                      statusFilter === k
                        ? "bg-[#EF742C] text-white border-[#EF742C]"
                        : "bg-white text-gray-600 border-gray-300 hover:border-[#EF742C]"
                    }`}
                  >
                    {label} ({counts[k] || 0})
                  </button>
                ))}
              </div>

              {/* Rows */}
              <div className="overflow-auto max-h-[460px] border border-gray-200 rounded-xl">
                <table className="w-full min-w-[1200px] text-sm border-collapse">
                  <thead className="sticky top-0 bg-[#EF742C] text-white">
                    <tr>
                      {["Row", "Status", "Date", "Description", "Mode", "Head of Account", "Bank", "Credit", "Debit", "Transaction ID", "Notes"].map((h) => (
                        <th key={h} className="px-3 py-2 text-left font-semibold whitespace-nowrap">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.slice(0, MAX_PREVIEW_ROWS).map((r) => {
                      const rec = r.record || {};
                      const notes = [...(r.errors || []), ...(r.warnings || [])];
                      return (
                        <tr key={r.rowNumber} className="border-b border-gray-100 align-top">
                          <td className="px-3 py-2 text-gray-500">{r.rowNumber}</td>
                          <td className="px-3 py-2">
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${STATUS_STYLES[r.status]}`}>
                              {STATUS_LABELS[r.status]}
                            </span>
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">{fmtDate(rec.date)}</td>
                          <td className="px-3 py-2 max-w-[220px]">{rec.description || "-"}</td>
                          <td className="px-3 py-2">{rec.modeOfPayment || "-"}</td>
                          <td className="px-3 py-2">{rec.headOfAccount || "-"}</td>
                          <td className="px-3 py-2">{rec.bank || "-"}</td>
                          <td className="px-3 py-2 text-green-700 whitespace-nowrap">{rec.credit ? inr(rec.credit) : "-"}</td>
                          <td className="px-3 py-2 text-red-600 whitespace-nowrap">{rec.debit ? inr(rec.debit) : "-"}</td>
                          <td className="px-3 py-2 text-gray-600 whitespace-nowrap">{rec.transactionId || "-"}</td>
                          <td className={`px-3 py-2 text-xs ${r.errors?.length ? "text-red-600" : "text-amber-700"}`}>
                            {notes.join("; ") || ""}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {visibleRows.length === 0 && (
                  <div className="p-4 text-center text-gray-400 text-sm">No rows in this view.</div>
                )}
                {visibleRows.length > MAX_PREVIEW_ROWS && (
                  <div className="p-3 text-center text-gray-500 text-xs bg-gray-50">
                    Showing first {MAX_PREVIEW_ROWS} of {visibleRows.length} rows. All of them will be imported.
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-gray-200">
          <button
            onClick={close}
            disabled={importing}
            className="px-5 py-2 border border-gray-300 rounded-lg text-sm font-medium text-gray-600 hover:bg-gray-50"
          >
            Cancel
          </button>
          <button
            onClick={handleImport}
            disabled={!canImport}
            className="px-6 py-2 bg-[#EF742C] text-white rounded-lg text-sm font-semibold hover:bg-[#d9631f] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {importing
              ? "Importing…"
              : s
              ? s.ready > 0
                ? `Import ${s.ready.toLocaleString("en-IN")} record${s.ready === 1 ? "" : "s"}`
                : "Apply opening balance only"
              : "Import"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default BankStatementImport;