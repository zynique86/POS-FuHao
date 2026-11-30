// Bar Order Ticket.  Beverages only — bartenders don't need the food lines, so
// if an item carries a category snapshot it's filtered out when category !==
// 'drinks' (station-based routing in index.js already does this; the extra
// filter here is a belt-and-braces guard in case a mixed job slips through).
//
// Prices are deliberately omitted — the kitchen/bar tickets never show money.
// Entry shapes: see receipt.js.

const {
  WIDTH, DEFAULT_TZ, twoCol, wrap, centre,
  fmtTime, ticketNumber,
} = require('./format');
const { takeawayBanner, TAKEAWAY_TAG_RE, PACKAGING_RE } = require('./order-type');

// Modifier bullets for drinks: *** MOD: EXTRA ICE ***, with "- NOTE" for free
// text notes (per the mockup).  Add-on / temp aren't typical for drinks.
// Same 4-space gutter as kitchen.js — see the note there.
const GUTTER = '    ';

// Priced modifiers are saved as "Add prawn 虾 (+RM1.00)".  Kitchen and bar
// tickets never show money, so drop the "(+RM…)" tag (and a shared
// plate's "(RM7.50 x 2)") before printing.
function stripAddonPrice(text) {
  return String(text ?? '').replace(/\s*\(\+?\s*RM\s*\d[^)]*\)/gi, '').trim();
}

function modifierLine(raw) {
  const text = stripAddonPrice(raw);
  if (!text) return null;
  if (TAKEAWAY_TAG_RE.test(text)) return `${GUTTER}*** ${text.toUpperCase()} ***`;
  if (PACKAGING_RE.test(text)) return null;
  const size = /^size\s*:\s*(.+)$/i.exec(text);
  if (size) return `${GUTTER}*** SIZE: ${size[1].toUpperCase()} ***`;
  return `${GUTTER}*** MOD: ${text.toUpperCase()} ***`;
}

function noteLine(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  return `${GUTTER}- ${text.toUpperCase()}`;
}

function isDrink(item) {
  // Items we route to the bar either carry explicit category 'drinks' or no
  // category snapshot at all (older rows).  Keep the latter so historical
  // orders still print.
  if (!item || !item.category) return true;
  return String(item.category).toLowerCase() === 'drinks';
}

function build(data) {
  const {
    order = {},
    items = [],
    tz = DEFAULT_TZ,
    now = new Date(),
    stationLabel = 'BAR',
    headerLabel = '[BAR ORDER]',
  } = data || {};

  const drinks = items.filter(isDrink);
  const out = [];

  // --- Header strip -------------------------------------------------------
  out.push({ rule: '=' });
  out.push({ text: twoCol(headerLabel, `TICKET #: ${order.code || ticketNumber(order.id)}`, WIDTH), bold: true });
  out.push({ rule: '-' });

  const table   = order.tableLabel || (order.table != null ? String(order.table) : '-');
  const orderType = order.type || 'Dine-In';
  const timeStr = fmtTime(now, tz);
  const server  = order.server || '-';

  out.push(twoCol(`TABLE: ${table}`, `ORDER: ${orderType}`, WIDTH));
  out.push(twoCol(`TIME: ${timeStr}`, `SERVER: ${server}`, WIDTH));
  for (const l of takeawayBanner(order, centre, WIDTH)) out.push(l);
  out.push({ rule: '=' });
  out.push({ feed: 1 });

  // --- Drinks -------------------------------------------------------------
  let totalDrinks = 0;
  drinks.forEach((it, idx) => {
    const qty = Number(it.qty ?? 1) || 1;
    totalDrinks += qty;
    const name = String(it.name || '').toUpperCase();
    const header = `[${qty}] ${name}`;
    const wrapped = wrap(header, WIDTH);
    out.push({ text: wrapped[0], bold: true });
    for (const l of wrapped.slice(1)) out.push({ text: '    ' + l, bold: true });

    if (it.takeaway && !order.takeaway && !/take\s*away/i.test(String(it.options || ''))) {
      out.push({ text: `${GUTTER}*** TAKE AWAY 打包 ***`, bold: true });
    }
    if (it.options) {
      for (const p of String(it.options).split(/,|\n/)) {
        const l = modifierLine(p);
        if (l) out.push({ text: l, bold: true });
      }
    }
    if (it.note) {
      const l = noteLine(it.note);
      if (l) out.push(l);
    }

    if (idx < drinks.length - 1) out.push({ feed: 1 });
  });

  // --- Footer -------------------------------------------------------------
  out.push({ feed: 1 });
  out.push({ rule: '=' });
  out.push(twoCol(`Total Drinks: ${totalDrinks}`, `Station: ${String(stationLabel).toUpperCase()}`, WIDTH));
  out.push({ rule: '=' });

  out.push({ feed: 3 });
  out.push({ cut: true });

  return out;
}

module.exports = { build, modifierLine, noteLine, isDrink };
