// Invoice PDF attached to customer emails. Mirrors the on-screen A4 invoice (src/components/InvoiceDocument.jsx):
// company, bill-to, lines, totals, payment schedule, payments received, pay-online QR code, terms.
// Uses the standard PDF fonts, which have no rupee sign, so INR amounts read "INR 1,234.00".
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type PDFImage } from "npm:pdf-lib@1.17.1";
import qrcode from "npm:qrcode-generator@1.4.4";

type Any = Record<string, any>;
export type PdfData = { org: Any; inv: Any; customer: Any; lines: Any[]; instalments: Any[]; payments: Any[]; payUrl: string | null };

// Characters the standard (WinAnsi) fonts can draw; anything else becomes "?" so the PDF never fails on odd text.
const WIN_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
function safe(s: unknown) {
  return String(s ?? "").replace(/₹/g, "INR ").replace(/[\t\r]/g, " ").split("").map((c) => {
    const n = c.charCodeAt(0);
    return (n >= 32 && n <= 126) || (n >= 160 && n <= 255) || WIN_EXTRA.includes(c) ? c : "?";
  }).join("");
}
const SYM: Record<string, string> = { INR: "INR ", USD: "$", EUR: "€", GBP: "£", AUD: "A$", AED: "AED ", SGD: "S$", CAD: "C$" };
function money(v: unknown, cur: string) {
  const n = Number(v) || 0;
  return (SYM[cur] ?? `${cur} `) + n.toLocaleString(cur === "INR" ? "en-IN" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
// DD-MM-YYYY
function fd(s: unknown) {
  if (!s) return "";
  const [y, m, d] = String(s).slice(0, 10).split("-");
  return y && m && d ? `${d}-${m}-${y}` : String(s);
}
const istDate = (ts: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(ts));
const ST_LBL: Record<string, string> = { draft: "Draft", sent: "Unpaid", partial: "Partially paid", paid: "Paid", overdue: "Overdue", cancelled: "Cancelled" };
const INST_LBL: Record<string, string> = { paid: "Paid", part: "Part paid", overdue: "Overdue", open: "Upcoming" };
const invStatus = (i: Any) => (i.status === "cancelled" ? "cancelled" : i.display_status === "overdue" ? (Number(i.paid) > 0.005 ? "partial" : "sent") : (i.display_status ?? i.status));

const INK = rgb(0.067, 0.067, 0.067), MUTED = rgb(0.38, 0.4, 0.45), LINE = rgb(0.85, 0.86, 0.89), BRAND = rgb(0.106, 0.153, 0.361);
const W = 595.28, H = 841.89, M = 42; // A4 in points, margin

async function logoImage(doc: PDFDocument, url?: string | null): Promise<PDFImage | null> {
  if (!url) return null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const b = new Uint8Array(await r.arrayBuffer());
    if (b[0] === 0x89 && b[1] === 0x50) return await doc.embedPng(b);
    if (b[0] === 0xff && b[1] === 0xd8) return await doc.embedJpg(b);
  } catch { /* no logo */ }
  return null;
}

export async function invoicePdf(d: PdfData): Promise<Uint8Array> {
  const { org, inv, customer, lines, instalments, payments } = d;
  const cur = inv.currency;
  const doc = await PDFDocument.create();
  doc.setTitle(`Invoice ${inv.number}`); doc.setAuthor(org.name); doc.setCreator(org.white_label ? org.name : "TravoCloud Payments");
  const font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold), mono = await doc.embedFont(StandardFonts.Courier);
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;

  const text = (t: unknown, x: number, yy: number, o: { f?: PDFFont; s?: number; c?: any; right?: boolean } = {}) => {
    const f = o.f ?? font, s = o.s ?? 9, str = safe(t);
    page.drawText(str, { x: o.right ? x - f.widthOfTextAtSize(str, s) : x, y: yy, size: s, font: f, color: o.c ?? INK });
  };
  const wrap = (t: unknown, width: number, f: PDFFont, s: number) => {
    const out: string[] = [];
    for (const para of safe(t).split("\n")) {
      let cur = "";
      for (const w of para.split(" ")) {
        const next = cur ? `${cur} ${w}` : w;
        if (f.widthOfTextAtSize(next, s) <= width || !cur) cur = next; else { out.push(cur); cur = w; }
      }
      out.push(cur);
    }
    return out;
  };
  const need = (h: number) => { if (y - h < M + 30) { page = doc.addPage([W, H]); y = H - M; } };
  const hr = (yy: number) => page.drawLine({ start: { x: M, y: yy }, end: { x: W - M, y: yy }, thickness: 0.6, color: LINE });
  const label = (t: string) => { need(24); text(t.toUpperCase(), M, y, { f: bold, s: 7.5, c: MUTED }); y -= 12; };

  // ---- header: company (left), invoice meta (right)
  const logo = await logoImage(doc, org.logo_url);
  let ly = y;
  if (logo) {
    const sc = Math.min(140 / logo.width, 42 / logo.height);
    page.drawImage(logo, { x: M, y: ly - logo.height * sc, width: logo.width * sc, height: logo.height * sc });
    ly -= logo.height * sc + 8;
    text(org.name, M, ly - 9, { f: bold, s: 10 }); ly -= 13;
  } else { text(org.name, M, ly - 14, { f: bold, s: 16, c: BRAND }); ly -= 22; }
  for (const l of [...(org.address ? wrap(org.address, 250, font, 8.5) : []), [org.email, org.phone].filter(Boolean).join(" · "), org.gstin ? `GSTIN ${org.gstin}` : ""].filter(Boolean)) {
    text(l, M, ly - 9, { s: 8.5, c: MUTED }); ly -= 11.5;
  }
  const status = invStatus(inv);
  text("INVOICE", W - M, y - 18, { f: bold, s: 20, c: BRAND, right: true });
  const meta: [string, string][] = [["Invoice code", inv.number], ...(inv.invoice_ref ? [["Invoice No.", String(inv.invoice_ref)]] as [string, string][] : []),
    ...(inv.file_code ? [["File code", String(inv.file_code)]] as [string, string][] : []), ["Issue date", fd(inv.issue_date)]];
  if (status !== "paid" && status !== "cancelled" && inv.next_due_date) meta.push(["Next due", fd(inv.next_due_date)]);
  meta.push(["Currency", cur], ["Status", ST_LBL[status] ?? status]);
  let my = y - 36;
  // long codes (e.g. a file code) push the label column left, up to 200pt of value; anything longer is set smaller
  const isCode = (k: string) => k === "Invoice code" || k === "Invoice No." || k === "File code";
  const vSize = (k: string, v: string) => { const w = (isCode(k) ? mono : bold).widthOfTextAtSize(safe(v), 9); return w > 200 ? 9 * 200 / w : 9; };
  const vW = Math.max(...meta.map(([k, v]) => Math.min(200, (isCode(k) ? mono : bold).widthOfTextAtSize(safe(v), 9))));
  const labelX = W - M - Math.max(150, vW + 56);
  for (const [k, v] of meta) { text(k, labelX, my, { s: 8.5, c: MUTED }); text(v, W - M, my, { f: isCode(k) ? mono : bold, s: vSize(k, v), right: true }); my -= 13; }
  y = Math.min(ly, my) - 10;
  if (status === "paid") text("PAID", labelX, my - 6, { f: bold, s: 18, c: rgb(0.13, 0.55, 0.3) });
  hr(y); y -= 16;

  // ---- parties
  const left = [customer.company, customer.address_line1, customer.address_line2, [customer.city, customer.state, customer.zip].filter(Boolean).join(", "), customer.country].filter(Boolean);
  const right = [customer.email, customer.phone, customer.tax_id ? `Tax / VAT ID: ${customer.tax_id}` : ""].filter(Boolean);
  text("BILL TO", M, y, { f: bold, s: 7.5, c: MUTED }); y -= 13;
  text(customer.name, M, y, { f: bold, s: 10 });
  let py = y - 12, ry = y;
  for (const l of left) { text(l, M, py, { s: 8.5 }); py -= 11.5; }
  for (const l of right) { text(l, W / 2 + 20, ry, { s: 8.5 }); ry -= 11.5; }
  y = Math.min(py, ry) - 10;

  // ---- lines
  const cols = { n: M, desc: M + 22, qty: W - M - 170, rate: W - M - 95, amt: W - M };
  const linesHead = () => {
    page.drawRectangle({ x: M, y: y - 4, width: W - 2 * M, height: 16, color: rgb(0.95, 0.96, 0.98) });
    text("#", cols.n + 2, y, { f: bold, s: 8 }); text("Description", cols.desc, y, { f: bold, s: 8 });
    text("Qty", cols.qty, y, { f: bold, s: 8, right: true }); text("Rate", cols.rate, y, { f: bold, s: 8, right: true }); text("Amount", cols.amt - 2, y, { f: bold, s: 8, right: true });
    y -= 18;
  };
  need(40); linesHead();
  lines.forEach((l, k) => {
    const dl = wrap(l.description, cols.qty - cols.desc - 40, font, 9);
    need(dl.length * 11.5 + 6);
    text(k + 1, cols.n + 2, y);
    dl.forEach((s, i) => text(s, cols.desc, y - i * 11.5));
    text(Number(l.qty), cols.qty, y, { right: true }); text(money(l.rate, cur), cols.rate, y, { right: true });
    text(money(Number(l.qty) * Number(l.rate), cur), cols.amt - 2, y, { right: true });
    const last = y - (dl.length - 1) * 11.5;
    hr(last - 5); y = last - 17;
  });
  y -= 8;

  // ---- notes (left) and totals (right)
  const tot: [string, string, boolean][] = [["Subtotal", money(inv.subtotal, cur), false]];
  if (Number(inv.tax) > 0) tot.push([`Tax (${Number(inv.tax_pct)}%)`, money(inv.tax, cur), false]);
  tot.push(["Total", money(inv.total, cur), true], ["Paid", money(inv.paid, cur), false], ["Balance due", money(Math.max(0, Number(inv.due)), cur), true]);
  need(tot.length * 14 + 10);
  const noteLines = inv.notes ? wrap(inv.notes, 250, font, 8.5) : [];
  let ny = y;
  if (noteLines.length) { text("NOTE", M, ny, { f: bold, s: 7.5, c: MUTED }); ny -= 12; for (const l of noteLines.slice(0, 12)) { text(l, M, ny, { s: 8.5 }); ny -= 11; } }
  let ty = y;
  for (const [k, v, strong] of tot) {
    text(k, W - M - 190, ty, { f: strong ? bold : font, s: strong ? 10 : 9, c: strong ? INK : MUTED });
    text(v, W - M - 2, ty, { f: strong ? bold : font, s: strong ? 10 : 9, right: true }); ty -= 15;
  }
  y = Math.min(ny, ty) - 12;

  // ---- compact tables
  const table = (title: string, head: string[], widths: number[], rows: string[][], rightFrom: number) => {
    if (!rows.length) return;
    need(40); label(title);
    const xs: number[] = []; let x = M; for (const w of widths) { xs.push(x); x += w; }
    const fit = (s: string, w: number, f: PDFFont) => { let t = safe(s); if (f.widthOfTextAtSize(t, 8) <= w) return t; while (t && f.widthOfTextAtSize(t + "…", 8) > w) t = t.slice(0, -1); return t + "…"; };
    const cell = (s: string, i: number, f: PDFFont) => { const t = fit(s, widths[i] - 8, f); return i >= rightFrom ? text(t, xs[i] + widths[i] - 2, y, { f, s: 8, right: true }) : text(t, xs[i] + 2, y, { f, s: 8 }); };
    head.forEach((h, i) => cell(h, i, bold)); y -= 4; hr(y); y -= 10;
    for (const r of rows) { need(14); r.forEach((c, i) => cell(c, i, font)); y -= 12; }
    y -= 8;
  };
  const tw = W - 2 * M;
  table("Payment schedule", ["Schedule", "Due date", "Share", "Amount", "Paid", "Status"], [tw * 0.26, tw * 0.15, tw * 0.1, tw * 0.17, tw * 0.17, tw * 0.15],
    instalments.map((s) => [s.label, fd(s.due_date), `${Number(s.pct ?? 0)}%`, money(s.amount, cur), money(s.paid_amount, cur), INST_LBL[s.status] ?? s.status]), 2);
  table("Payments received", ["Date", "Method", "Reference", "Amount"], [tw * 0.17, tw * 0.33, tw * 0.3, tw * 0.2],
    payments.map((p) => [fd(istDate(p.paid_at)), p.method || "-", p.tracking_id || "-", money(p.amount, cur)]), 3);

  // ---- pay online (QR)
  if (d.payUrl && status !== "paid" && status !== "cancelled") {
    need(80);
    const q = qrcode(0, "M"); q.addData(d.payUrl); q.make();
    const n = q.getModuleCount(), size = 64, cell = size / n, top = y;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) page.drawRectangle({ x: M + c * cell, y: top - (r + 1) * cell, width: cell + 0.05, height: cell + 0.05, color: INK });
    text("Pay online", M + size + 14, top - 12, { f: bold, s: 10 });
    text("Scan the code or open the link to pay securely online.", M + size + 14, top - 26, { s: 8.5, c: MUTED });
    wrap(d.payUrl, W - 2 * M - size - 20, mono, 8).forEach((l, i) => text(l, M + size + 14, top - 40 - i * 10, { f: mono, s: 8 }));
    y = top - size - 14;
  }

  // ---- terms
  if (org.terms) {
    label("Terms");
    for (const l of wrap(org.terms, W - 2 * M, font, 8)) { need(12); text(l, M, y, { s: 8, c: MUTED }); y -= 10.5; }
  }

  // ---- footer on every page
  const foot = `This is a computer-generated invoice and does not need a signature.${org.white_label ? "" : " · Powered by TravoCloud Payments"}`;
  const pages = doc.getPages();
  pages.forEach((pg, i) => {
    const s = safe(foot);
    pg.drawText(s, { x: (W - font.widthOfTextAtSize(s, 7.5)) / 2, y: 22, size: 7.5, font, color: MUTED });
    if (pages.length > 1) { const p = `Page ${i + 1} of ${pages.length}`; pg.drawText(p, { x: W - M - font.widthOfTextAtSize(p, 7.5), y: 22, size: 7.5, font, color: MUTED }); }
  });
  return await doc.save();
}

export const pdfName = (number: string) => `Invoice-${String(number).replace(/[^A-Za-z0-9-]+/g, "-").replace(/-+/g, "-")}.pdf`;
