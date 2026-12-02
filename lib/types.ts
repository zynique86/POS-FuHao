// Shared DB row types — mirror the Supabase schema.
// Kept in one place so pages, services and the printer stay in sync.

// A per-item modifier chip the waiter can toggle when adding the item to a
// cart. Each menu item carries its own list, so "No pork" is on the har gow
// but not on tea, and "Less sugar" is on tea but not on har gow.
export type ItemModifier = {
  label: string;     // English
  label_zh: string;  // Chinese (may be empty)
  // Add-on price in RM added to the item's price when this modifier is
  // picked (e.g. "Add prawn" +1.00).  Missing or 0 = free modifier.
  price?: number;
  // Heading this modifier is shown under on the POS popup, typed by the admin
  // (e.g. "Noodle 面类").  Missing/blank = automatic: Options, No or Add-ons.
  group?: string;
};

// A fixed-price portion size, e.g. "2 people" 2人份 RM13.00.  When an item
// has sizes, the waiter must pick one on the POS and its price replaces the
// item's base price.  Prices need not be linear (1 = 7.00, 2 = 13.00).
export type PortionSize = {
  label: string;     // English, e.g. "2 people"
  label_zh: string;  // Chinese (may be empty), e.g. "2人份"
  price: number;     // RM for ONE plate of this size
};

export type MenuItem = {
  id: number;
  name_en: string;
  name_zh: string | null;
  price: number;                     // base price; for drinks this is the HOT price
  price_cold: number | null;         // drinks only: COLD price. null = no hot/cold choice
  image_url: string | null;
  options_available: ItemModifier[];
  category: string;
  is_available: boolean;             // owner-controlled: is this on the menu at all
  temporarily_disabled: boolean;     // sold-out / paused for today only
  station: PrintStation;
  // Shared plate ("cook as pax"): RM taken off the price for EACH person when
  // one plate is cooked for several people to share.  0 / missing = the item
  // can't be ordered as a shared plate.  Column added by
  // migrations/share_plate.sql; older databases simply don't return it.
  share_discount?: number;
  // Order on the POS inside its category (low first).  Set in Admin > Menu >
  // Reorder.  Column added by migrations/menu_item_order.sql.
  position?: number;
  // Portion sizes with their own fixed prices.  Empty / missing = the item
  // has one price as before.  Column added by migrations/portion_sizes.sql.
  portion_sizes?: PortionSize[] | null;
  // Sold by the piece (e.g. Shui jiao RM1 each): on the POS the counter picks
  // PIECES for one bowl, and add-ons are charged once per bowl, not per
  // piece.  Column added by migrations/sold_by_piece.sql.
  sold_by_piece?: boolean;
  // "No kitchen ticket": still sold and billed, but left off every station
  // prep ticket and the kitchen display (e.g. Dim sum taken straight from
  // the steamer).  Column added by migrations/skip_kitchen_print.sql.
  skip_kitchen_print?: boolean;
  // Archived items are hidden everywhere but keep their sales history.
  // An item that was ever sold can't be deleted (migrations/data_foundations.sql).
  archived_at?: string | null;
  archived_by?: string | null;
  // Shown inside another item's card on the POS (e.g. Kopi O inside Kopi):
  // that item's id, or null for its own card.  See lib/variants.ts.
  // Column added by migrations/menu_variants.sql.
  variant_of?: number | null;
};

// Where a print job lands. Kitchen and bar are prep stations;
// cashier is the counter printer for receipts and refunds.
export type PrintStation = 'kitchen' | 'bar' | 'cashier';

// -------------------------------------------------------------------------
// CATEGORY → STATION ROUTING
// -------------------------------------------------------------------------
// Waiters pick from many menu categories (below) so items are easy to find.
// The back end collapses every category to just THREE printer stations, so the
// printer always knows exactly where to print:
//
//   'kitchen'  = BACK KITCHEN  (the wok)      → noodles, fried & rice
//   'cashier'  = FRONT KITCHEN (front counter)→ dim sum, buns, roasted, …
//   'bar'      = BAR                          → drinks
//
// (The station KEYS stay 'kitchen'/'cashier'/'bar' because each maps to a
//  printer IP in printer-service/.env — only the on-screen/printed LABELS say
//  "Back Kitchen" / "Front Kitchen" / "Bar".)
//
// The real source of truth is the category_station_routing table, which
// admins edit in Admin > Menu > "Categories & printers".  The table below is
// only the built-in fallback used before that loads (or if it can't load).
const CATEGORY_STATION: Record<string, PrintStation> = {
  // Back kitchen (wok)
  'noodles': 'kitchen',
  'noodles / fried': 'kitchen',
  'fried': 'kitchen',
  'rice': 'kitchen',
  // Bar
  'drinks': 'bar',
  // Front kitchen (front counter) — everything else
  'dim sum': 'cashier',
  'buns': 'cashier',
  'roasted': 'cashier',
  'other': 'cashier',
};

// Live routing loaded from the category_station_routing table (which admins
// edit in Admin > Menu > Categories & printers).  Filled by
// lib/categories.ts; until it loads, the built-in table above is used.
let liveCategoryStation: Record<string, PrintStation> | null = null;
export function setLiveCategoryStations(map: Record<string, PrintStation> | null) {
  liveCategoryStation = map;
}

// Categories whose packed items pay the take away packaging fee
// (category_station_routing.packaging_fee, ticked per category in Admin >
// Menu > Categories & printers).  Filled by lib/categories.ts.  Until it
// loads, only the built-in Drinks category charges.
let livePackagingFee: Set<string> | null = null;
export function setLivePackagingFeeCategories(keys: Set<string> | null) {
  livePackagingFee = keys;
}

export function chargesPackagingFee(category: string | null | undefined): boolean {
  const c = (category || '').trim().toLowerCase();
  if (livePackagingFee) return livePackagingFee.has(c);
  return c === 'drinks';
}

export function stationForCategory(
  category: string | null | undefined
): PrintStation {
  // Normalise so stray casing / spacing can't misroute an item.
  const c = (category || '').trim().toLowerCase();
  // Unknown / uncategorised items default to the front counter
  // (same rule as send_order() in the database).
  if (liveCategoryStation) return liveCategoryStation[c] ?? 'cashier';
  return CATEGORY_STATION[c] ?? 'cashier';
}

// Built-in default category list (fallback only — the live list comes from
// the database via useMenuCategories() in lib/categories.ts).  Each one routes to one of the three printer stations via
// stationForCategory() above (shown in the comments).  Chinese labels stay
// visible alongside the English so everyone sees both.
export const MENU_CATEGORIES: { key: string; label: string; label_zh: string; emoji: string }[] = [
  { key: 'Dim Sum', label: 'Dim Sum',       label_zh: '點心', emoji: '🥟' }, // → front kitchen
  { key: 'Buns',    label: 'Buns',          label_zh: '包點', emoji: '🫓' }, // → front kitchen
  { key: 'Noodles', label: 'Noodles',       label_zh: '麵類', emoji: '🍜' }, // → back kitchen
  { key: 'Fried',   label: 'Fried',         label_zh: '油炸', emoji: '🍤' }, // → back kitchen
  { key: 'Rice',    label: 'Rice / Congee', label_zh: '飯 / 粥', emoji: '🍚' }, // → back kitchen
  { key: 'Roasted', label: 'Roasted Meats', label_zh: '燒味', emoji: '🍖' }, // → front kitchen
  { key: 'Drinks',  label: 'Drinks',        label_zh: '飲料', emoji: '🫖' }, // → bar
  { key: 'Other',   label: 'Other',         label_zh: '其他', emoji: '🍽️' }, // → front kitchen
];

export type OrderItem = {
  id: number;
  order_id: number;
  menu_item_id: number | null;
  name_snapshot: string;
  name_zh_snapshot: string | null;
  qty: number;
  price_at_time: number;
  options: string | null;   // comma-separated modifier chips; priced ones end in "(+RM1.00)"
  // price_at_time is the UNIT price including any modifier add-ons.
  note: string | null;      // free-text kitchen note
  kitchen_status: string;
  voided_at: string | null;
  void_reason: string | null;
  voided_by: string | null;
  // Menu category the line was ordered under (snapshot) and whether it is a
  // custom / open-price line typed in on the POS (menu_item_id is null).
  // Columns added by migrations/custom_item.sql; older rows/DBs omit them.
  category?: string | null;
  is_custom?: boolean;
  // Snapshot of the menu item's "No kitchen ticket" setting when the order
  // was sent (migrations/skip_kitchen_print.sql).  True = not on any station
  // ticket or kitchen display; still on the bill and receipt.
  skip_kitchen_print?: boolean;
  // Added with "Add to Order" (food already served, nothing printed).
  added_without_kitchen?: boolean;
};

export type OrderStatus = 'open' | 'closed' | 'paid' | 'void' | 'refunded';

// 'dine_in' = eaten at a table (table_number set).
// 'takeaway' = customer with no table: table_number is null and the order
// is called by its daily take away number (takeaway_no) or customer name.
// 'phone' = phone order for pick-up (migrations/data_foundations.sql): no
// table, packed like take away, numbered P-001.  No POS button yet.
export type OrderType = 'dine_in' | 'takeaway' | 'phone';

export type Order = {
  id: number;
  table_number: number | null;   // null for take away orders
  // Columns added by migrations/takeaway.sql; older rows/DBs omit them.
  order_type?: OrderType;
  takeaway_no?: number | null;   // 1, 2, 3 … restarts every business day
  // Daily number per order type (migrations/order_numbers.sql), shown as
  // D-012 / T-005 via orderCode() in lib/order-type.ts.
  order_no?: number | null;
  customer_name?: string | null;
  customer_phone?: string | null;
  status: OrderStatus;
  subtotal: number;
  service_charge: number;
  tax: number;
  rounding: number;
  discount: number;             // flat RM amount subtracted from total
  discount_reason: string | null;
  total: number;
  created_at: string;
  paid_at: string | null;
  payment_method: string | null;
  voided_at: string | null;
  void_reason: string | null;
  voided_by: string | null;
  refunded_at: string | null;
  refund_reason: string | null;
  refunded_by: string | null;
  // Who sent the order from the POS.  Recorded at insert time so the
  // Kitchen, Bar and Cashier screens can show it.
  taken_by_email: string | null;
  taken_by_name: string | null;
  // migrations/data_foundations.sql
  sst_pct?: number | null;            // SST % this bill was charged at
  service_charge_pct?: number | null; // service charge % this bill was charged at
  discounted_by?: string | null;
  discounted_at?: string | null;
  receipt_no?: number | null;         // running receipt number, set when fully paid
  business_date?: string | null;      // YYYY-MM-DD in Malaysia time
};

export type ShopSettings = {
  id: 1;
  shop_name: string;
  shop_name_zh: string;
  address: string;
  sst_pct: number;
  service_charge_pct: number;
  round_to_5_sen: boolean;
  // Receipt header/footer details — printed by printer-service/index.js.
  // Blank means the line is left off the receipt.
  phone?: string | null;
  tax_id?: string | null;
  // Company registration no. (SSM), printed on receipts. migrations/data_foundations.sql
  company_reg_no?: string | null;
  wifi_ssid?: string | null;
  wifi_password?: string | null;
  receipt_thank_you?: string | null;
  receipt_come_again?: string | null;
  // Public URL of the shop's static payment QR image (TNG eWallet / DuitNow
  // National QR), uploaded in Admin > Settings. Blank = none uploaded.
  payment_qr_url?: string | null;
  // RM added to each drink packed to take away (cup / bag).  0 = no charge.
  // Column added by migrations/takeaway.sql.
  takeaway_drink_fee?: number;
  // Undefined until migrations/customer_copy_setting.sql runs.
  print_customer_copy?: boolean;
  updated_at: string;
};

export type PayMethod = 'cash' | 'duitnow_qr' | 'card' | 'bank_transfer' | 'other';

export const PAY_METHOD_LABELS: Record<PayMethod, { label: string; emoji: string }> = {
  cash:          { label: 'Cash',          emoji: '💵' },
  duitnow_qr:    { label: 'TNG / DuitNow', emoji: '📱' },
  card:          { label: 'Card',          emoji: '💳' },
  bank_transfer: { label: 'Bank Transfer', emoji: '🏦' },
  other:         { label: 'Other',         emoji: '📝' },
};

export type Payment = {
  id: number;
  order_id: number;
  method: PayMethod;
  amount: number;
  received: number | null;
  change_given: number | null;
  status: string;
  created_at: string;
  // Cash 5 sen rounding included in `amount` (0 for card / QR).
  rounding?: number | null;
  recorded_by?: string | null;
};

export type RestockRequest = {
  id: number;
  // Daily restock number (migrations/order_numbers.sql), shown as R-003.
  restock_no?: number | null;
  // Null for restock-only entries (not on the sales menu).
  menu_item_id: number | null;
  // Entry in the editable restock list (migrations/restock_items.sql).
  // Missing / null on requests made before that migration.
  restock_item_id?: number | null;
  item_name_snapshot: string;
  item_name_zh_snapshot: string | null;
  unit_snapshot?: string | null;
  qty_wanted: number | null;
  note: string | null;
  requested_at: string;
  requested_by: string | null;
  fulfilled_at: string | null;
  fulfilled_by: string | null;
};

// One entry in the editable restock list (Admin > Restock list).
export type RestockItem = {
  id: number;
  name_en: string;
  name_zh: string | null;
  unit: string | null;           // e.g. "baskets", "trays"
  menu_item_id: number | null;   // linked menu item (for its photo), or null
  position: number;
  archived_at: string | null;
  archived_by: string | null;
  created_at: string;
};

// -------------------------------------------------------------------------
// ORDER ACTION LOG
// -------------------------------------------------------------------------
// Accountability trail for order-level actions any staff member can take:
// removing a whole order, or moving it to a different table.  Each row
// records who did it and why.
export type OrderLogAction =
  | 'remove_order'
  | 'change_table'
  | 'remove_item'
  | 'custom_item'
  | 'add_no_kitchen'    // "Add to Order": items billed, no kitchen ticket
  | 'discount'
  | 'refund'
  | 'menu_change'       // menu item added / price changed / archived (order_id null)
  | 'settings_change'   // tax, service charge, rounding, fee (order_id null)
  | 'reprint'           // customer receipt or bill reprinted
  | 'shift_open'        // the rest are shop-wide (order_id null)
  | 'shift_close'
  | 'shift_change'
  | 'expense'
  | 'staff_change'      // staff login added/removed/edited in Supabase Auth
  | 'login'
  | 'logout'
  | 'pay_out'           // cash paid out of the drawer during a shift
  | 'float_correction'; // admin corrected a shift's opening float

export type OrderLog = {
  id: number;
  order_id: number | null;
  table_number: number | null;
  action: OrderLogAction;
  reason: string;
  actor_email: string | null;
  actor_name: string | null;
  details: Record<string, unknown> | null;  // e.g. { from_table, to_table }
  created_at: string;
};

// -------------------------------------------------------------------------
// STAFF + PERMISSIONS
// -------------------------------------------------------------------------

// Two roles, stored in each Supabase user's user_metadata.
//   staff  → everything except /admin/*
//   admin  → everything
export type StaffRole = 'staff' | 'admin';

// -------------------------------------------------------------------------
// EXPENSES
// -------------------------------------------------------------------------

// Six kinds cover everything the client's spec asked for.  A row records the
// actual cash going out, no attempt to attribute it to a specific dish.
export type ExpenseKind =
  | 'wages'
  | 'meal'
  | 'purchase'
  | 'other'
  | 'rent'
  | 'utility';

export const EXPENSE_LABELS: Record<ExpenseKind, { label: string; emoji: string }> = {
  wages:    { label: 'Staff Wages',   emoji: '💰' },
  meal:     { label: 'Staff Meal',    emoji: '🍱' },
  purchase: { label: 'Daily Purchase',emoji: '🛒' },
  other:    { label: 'Other Expense', emoji: '📝' },
  rent:     { label: 'Rent',          emoji: '🏢' },
  utility:  { label: 'Utility',       emoji: '💡' },
};

export type Expense = {
  id: number;
  kind: ExpenseKind;
  business_date: string;    // YYYY-MM-DD
  amount: number;
  payment_method: PayMethod | null;
  description: string | null;
  supplier: string | null;
  receipt_url: string | null;
  // Wages-specific — just a name snapshot, no FK
  staff_name: string | null;
  hours: number | null;
  normal_wage: number | null;
  ot_amount: number | null;
  other_amount: number | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
  // Cash taken out of the drawer during an open shift (a pay out).  It is
  // linked to that shift and comes off the shift's expected cash.
  paid_from_drawer?: boolean;
  shift_id?: number | null;
};
