// Dine-in vs take away on printed tickets.  Mirrors lib/order-type.ts in
// the web app.  Orders saved before the take away update have no
// order_type and are dine-in.

const TAKEAWAY_TAG_RE = /^take\s*away\b/i;   // "Take away 打包" option tag
const PACKAGING_RE = /^packaging\b/i;         // "Packaging (+RM0.20)" fee line

function isTakeawayOrder(row) {
  if (!row) return false;
  if (row.order_type === 'takeaway') return true;
  return row.order_type == null && row.table_number == null;
}

// Fields the layouts read from `order`: type, tableLabel, takeaway,
// takeawayNo, customer.
function orderView(row) {
  if (isTakeawayOrder(row)) {
    const no = row.takeaway_no != null ? row.takeaway_no : row.id;
    return {
      id: row.id,
      table: null,
      tableLabel: `TA #${no}`,
      type: 'TAKE AWAY',
      takeaway: true,
      takeawayNo: no,
      customer: row.customer_name || null,
      phone: row.customer_phone || null,
      server: row.taken_by_name,
    };
  }
  return {
    id: row.id,
    table: row.table_number,
    type: 'Dine-In',
    takeaway: false,
    server: row.taken_by_name,
  };
}

// Banner printed under a ticket header for a take away order.
function takeawayBanner(order, centre, width) {
  if (!order || !order.takeaway) return [];
  const out = [{ text: centre(`*** TAKE AWAY 打包 #${order.takeawayNo} ***`, width), bold: true }];
  if (order.customer) out.push({ text: centre(String(order.customer).toUpperCase(), width), bold: true });
  return out;
}

module.exports = { isTakeawayOrder, orderView, takeawayBanner, TAKEAWAY_TAG_RE, PACKAGING_RE };
