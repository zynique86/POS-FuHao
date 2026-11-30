// Dine-in vs take away on printed tickets.  Mirrors lib/order-type.ts in
// the web app.  Orders saved before the take away update have no
// order_type and are dine-in.

const TAKEAWAY_TAG_RE = /^take\s*away\b/i;   // "Take away 打包" option tag
const PACKAGING_RE = /^packaging\b/i;         // "Packaging (+RM0.20)" fee line

// Readable order number, same as orderCode() in lib/order-type.ts:
// D-012 dine-in, T-005 take away, P-002 phone order.  Daily
// number per type from migrations/order_numbers.sql, padded to 3 digits
// (grows past 999).  Orders saved before that have no number: "#<id>".
function formatNumberCode(prefix, no) {
  return `${prefix}-${String(no).padStart(3, '0')}`;
}

function orderCode(row) {
  if (!row) return '#0';
  const takeaway = isTakeawayOrder(row);
  const no = row.order_no != null ? row.order_no : (takeaway ? row.takeaway_no : null);
  if (no == null) return `#${row.id}`;
  return formatNumberCode(row.order_type === 'phone' ? 'P' : takeaway ? 'T' : 'D', no);
}

// "R-003" for a restock request; "#<id>" before the migration.
function restockCode(req) {
  if (!req) return '#0';
  if (req.restock_no != null) return formatNumberCode('R', req.restock_no);
  return `#${req.id}`;
}

function isTakeawayOrder(row) {
  if (!row) return false;
  // Phone orders (migrations/data_foundations.sql) are packed like take away.
  if (row.order_type === 'takeaway' || row.order_type === 'phone') return true;
  return row.order_type == null && row.table_number == null;
}

// Fields the layouts read from `order`: code, type, tableLabel, takeaway,
// takeawayNo, customer.
function orderView(row) {
  if (isTakeawayOrder(row)) {
    const code = orderCode(row);
    return {
      id: row.id,
      code,
      table: null,
      tableLabel: '-',
      type: row.order_type === 'phone' ? 'PHONE ORDER' : 'TAKE AWAY',
      takeaway: true,
      takeawayNo: code,
      customer: row.customer_name || null,
      phone: row.customer_phone || null,
      server: row.taken_by_name,
    };
  }
  return {
    id: row.id,
    code: orderCode(row),
    table: row.table_number,
    tableLabel: row.table_number != null ? String(row.table_number) : '-',
    type: 'Dine-In',
    takeaway: false,
    server: row.taken_by_name,
  };
}

// Banner printed under a ticket header for a take away order.
function takeawayBanner(order, centre, width) {
  if (!order || !order.takeaway) return [];
  const out = [{ text: centre(`*** TAKE AWAY 打包 ${order.takeawayNo} ***`, width), bold: true }];
  if (order.customer) out.push({ text: centre(String(order.customer).toUpperCase(), width), bold: true });
  return out;
}

module.exports = { isTakeawayOrder, orderCode, restockCode, formatNumberCode, orderView, takeawayBanner, TAKEAWAY_TAG_RE, PACKAGING_RE };
