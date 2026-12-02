// Customer receipt (front-of-house) layout.
//
// Returns an array of entries that the driver renders to the printer or dumps
// to stdout for preview.  An entry is one of:
//   - a plain string           → single left-aligned line (length <= WIDTH)
//   - { text, bold, align }    → one formatted line (align: 'left'|'center'|'right')
//   - { rule: '=' | '-' }      → a full-width horizontal rule
//   - { feed: n }              → n blank lines
//   - { cut: true }            → paper cut
//
// All strings have length <= WIDTH, enforced by assertWidth() in the tests.

const {
  WIDTH, DEFAULT_TZ, centre, twoCol, wrap,
  money, amount, fmtDate, fmtTime, receiptNumber,
} = require('./format');

function hasText(s) {
  return s != null && String(s).trim() !== '';
}

// Render one item block: "QTY  NAME ........ PRICE" with the price flush to the
// right margin.  Long names wrap onto continuation lines (indented under the
// name) so the price column never moves; modifiers wrap the same way.
const QTY_COL = 5;  // 2-char qty + 3 spaces

function itemLines(item) {
  const qty = String(item.qty ?? 1);
  const right = amount(Number(item.priceAtTime ?? 0) * Number(item.qty ?? 1));
  const nameW = Math.max(8, WIDTH - QTY_COL - right.length - 2);
  const nameLines = wrap(item.name ?? '', nameW);
  if (nameLines.length === 0) nameLines.push('');
  const out = [twoCol(`${qty.padStart(2, ' ')}   ${nameLines[0]}`, right, WIDTH)];
  for (const l of nameLines.slice(1)) out.push(' '.repeat(QTY_COL) + l);
  const subs = modifiersOf(item).map((m) => m.text);
  if (hasText(item.note)) subs.push(String(item.note));
  for (const t of subs) {
    const w = wrap(t, WIDTH - QTY_COL - 2);
    w.forEach((l, i) => out.push(' '.repeat(QTY_COL) + (i === 0 ? '- ' : '  ') + l));
  }
  return out;
}

// Normalise item.options into [{text}] with upcharge glued on, so the layout
// does not have to care whether the shop stores modifiers as a plain comma
// string ("Medium Rare, Extra Cheese") or already prefixed ("+Extra Cheese").
function modifiersOf(item) {
  if (!item || !item.options) return [];
  const raw = String(item.options);
  const parts = raw.split(/,|\n/).map((s) => s.trim()).filter(Boolean);
  return parts.map((p) => {
    // Strip a leading "+" or "- " waiter-ism so the display stays uniform;
    // the printed "-" bullet is added by itemLines() above.
    let text = p.replace(/^\+\s*/, '').replace(/^-\s*/, '').trim();
    return { text };
  });
}

// Label flush left, amount flush right at the paper width.  Used for every
// money row below the item list so all amounts share one right edge.  Long
// labels (e.g. a discount reason) are cut so the amount is never displaced.
function moneyRow(label, value) {
  const r = money(value);
  const max = WIDTH - r.length - 1;
  const l = label.length > max ? label.slice(0, max) : label;
  return twoCol(l, r, WIDTH);
}
const totalsRow = (label, value) => moneyRow(label, value);
const payLine = (label, value) => moneyRow(label, value);

function build(data) {
  const {
    shop = {},
    order = {},
    items = [],
    totals = {},
    payment = {},
    footer = {},
    tz = DEFAULT_TZ,
    now = new Date(),
    isReprint = false,
    // Bill printed before payment, for the customer to check.  Same items
    // and totals as the receipt, but no receipt number and no payment
    // lines, and it says NOT PAID at the top and bottom.
    isBill = false,
    paidSoFar = 0,      // part payments already recorded (split bill)
    cashTotal = null,   // amount to pay in cash after 5 sen rounding
  } = data || {};

  const out = [];

  // --- Header -------------------------------------------------------------
  out.push({ rule: '=' });
  for (const l of wrap(shop.name || 'SHOP', WIDTH)) {
    out.push({ text: centre(l, WIDTH), bold: true });
  }
  if (hasText(shop.nameZh)) {
    for (const l of wrap(shop.nameZh, WIDTH)) out.push(centre(l, WIDTH));
  }
  for (const addr of (shop.addressLines || []).filter(hasText)) {
    for (const l of wrap(addr, WIDTH)) out.push(centre(l, WIDTH));
  }
  if (hasText(shop.phone))  out.push(centre(`Tel: ${shop.phone}`, WIDTH));
  if (hasText(shop.regNo))  out.push(centre(`Co. Reg No: ${shop.regNo}`, WIDTH));
  if (hasText(shop.taxId))  out.push(centre(`SST Reg No: ${shop.taxId}`, WIDTH));
  if (isReprint && !isBill) out.push(centre('*** REPRINT ***', WIDTH));
  out.push({ rule: '=' });
  if (isBill) {
    out.push({ text: centre('BILL - NOT PAID', WIDTH), bold: true });
    out.push(centre('This is not a receipt', WIDTH));
    out.push({ rule: '=' });
  }
  out.push({ feed: 1 });

  // --- Metadata strip (date/time, receipt#/order-type, server/table) ------
  const dateStr = fmtDate(now, tz);
  const timeStr = fmtTime(now, tz);
  // Running receipt number from the database (orders.receipt_no, gapless,
  // set when the bill is fully paid).  Older orders keep the old style.
  const rcpt    = order.receiptNo != null ? String(order.receiptNo).padStart(6, '0') : receiptNumber(order.id, now, tz);
  const orderType = order.type || 'Dine-In';
  const table   = order.tableLabel || (order.table != null ? String(order.table) : '-');
  const server  = order.server || '-';

  out.push(twoCol(`Date: ${dateStr}`, `Time: ${timeStr}`, WIDTH));
  // "Order Type:" is the mockup wording, but 24-char receipt# + the full
  // label pushes past WIDTH on 80mm; abbreviate to "Order:" so a 4-digit
  // id still fits with margin to spare.
  if (isBill) out.push(twoCol('Bill (unpaid)', `Order: ${order.code || orderType}`, WIDTH));
  else out.push(twoCol(`Receipt #: ${rcpt}`, `Order: ${order.code || orderType}`, WIDTH));
  out.push(twoCol(`Server: ${server}`, order.takeaway ? (order.type === 'PHONE ORDER' ? 'Phone order' : 'Take away') : `Table: ${table}`, WIDTH));
  if (order.takeaway && hasText(order.customer)) out.push(`Customer: ${order.customer}`);
  out.push({ rule: '-' });

  // --- Item column header -------------------------------------------------
  out.push({ text: twoCol('QTY  ITEM', 'PRICE (RM)', WIDTH), bold: true });
  out.push({ rule: '-' });

  for (const it of items) {
    for (const l of itemLines(it)) out.push(l);
  }

  out.push({ rule: '-' });

  // --- Totals block (right-aligned) ---------------------------------------
  const subtotal = Number(totals.subtotal) || 0;
  const svc      = Number(totals.serviceCharge) || 0;
  const svcPct   = totals.serviceChargePct;
  const tax      = Number(totals.tax) || 0;
  const taxPct   = totals.taxPct;
  const discount = Number(totals.discount) || 0;
  const rounding = Number(totals.rounding) || 0;
  const total    = Number(totals.total) || 0;

  out.push(totalsRow('Subtotal', subtotal));
  if (svc > 0) {
    const label = svcPct ? `Svc Charge (${svcPct}%)` : 'Svc Charge';
    out.push(totalsRow(label, svc));
  }
  if (tax > 0) {
    const label = taxPct ? `SST / Tax (${taxPct}%)` : 'SST / Tax';
    out.push(totalsRow(label, tax));
  }
  if (discount > 0) {
    const label = totals.discountReason
      ? `Discount (${totals.discountReason})`
      : 'Discount';
    out.push(totalsRow(label, -discount));
  }
  if (rounding !== 0) out.push(totalsRow('Cash Rounding', rounding));
  // Underline above TOTAL — a short dashes rule inside the right block.
  out.push({ rule: '-' });
  out.push({ text: totalsRow('TOTAL', total), bold: true });
  out.push({ feed: 1 });

  if (isBill) {
    // What is still to pay.  No payment method, amount paid or change:
    // nothing has been settled by this slip.
    const paid = Number(paidSoFar) || 0;
    const balance = Math.max(0, Math.round((total - paid) * 100) / 100);
    if (paid > 0) {
      out.push(totalsRow('Paid so far', paid));
      out.push({ text: totalsRow('BALANCE TO PAY', balance), bold: true });
    }
    if (cashTotal != null && Math.abs(Number(cashTotal) - balance) >= 0.005) {
      out.push(totalsRow('If paying cash (5 sen)', Number(cashTotal)));
    }
    out.push({ rule: '-' });
    out.push({ text: centre('*** NOT PAID ***', WIDTH), bold: true });
    out.push(centre('Please pay at the counter', WIDTH));
    out.push({ rule: '=' });
    out.push({ feed: 3 });
    out.push({ cut: true });
    return out;
  }

  // --- Payment block (left-aligned) ---------------------------------------
  if (Array.isArray(payment.splits) && payment.splits.length > 1) {
    // Split bill: one row per payment (method + amount applied), then the
    // cash handed over in total and the change given back.
    out.push('Payments:');
    for (const sp of payment.splits) {
      out.push(moneyRow(`  ${sp.method}`, sp.amount));
    }
    const given = payment.splits.reduce((a, sp) => a + (Number(sp.received) || Number(sp.amount) || 0), 0);
    const change = payment.splits.reduce((a, sp) => a + (Number(sp.change) || 0), 0);
    out.push(payLine('Total Paid', given));
    out.push(payLine('Change Due', change));
  } else if (payment.method) {
    const label = payment.detail
      ? `Payment Method: ${payment.method} ${payment.detail}`
      : `Payment Method: ${payment.method}`;
    // Wrap long card detail lines so they never clip at the right margin.
    for (const l of wrap(label, WIDTH)) out.push(l);
  }
  if (!(Array.isArray(payment.splits) && payment.splits.length > 1)) {
    if (payment.amountPaid != null) out.push(payLine('Amount Paid', payment.amountPaid));
    if (payment.changeDue != null)  out.push(payLine('Change Due', payment.changeDue));
  }

  // --- Footer -------------------------------------------------------------
  out.push({ rule: '-' });
  if (hasText(footer.wifiSsid)) {
    const wifi = hasText(footer.wifiPassword)
      ? `Wifi: ${footer.wifiSsid} / Pass: ${footer.wifiPassword}`
      : `Wifi: ${footer.wifiSsid}`;
    for (const l of wrap(wifi, WIDTH)) out.push(centre(l, WIDTH));
  }
  out.push(centre(footer.thankYou || 'Thank you for dining with us!', WIDTH));
  out.push(centre(footer.comeAgain || 'Please Come Again Soon', WIDTH));
  out.push({ rule: '=' });

  out.push({ feed: 3 });
  out.push({ cut: true });

  return out;
}

module.exports = { build };
