'use client';

// The expense entry form, shared by Admin > Daily Expenses and the Cashier
// screen's Pay out button.
//
// "Paid from drawer" marks cash taken out of the till during an open shift
// (a pay out).  It is saved as a normal expense in the same list and
// categories, linked to the open shift, and comes off the shift's expected
// cash.  Pay outs go through the record_pay_out() database function, which
// staff can call even though only admins can write expenses directly
// (migrations/drawer_pay_outs.sql).

import { useEffect, useRef, useState } from 'react';
import { insertExpense, updateExpense } from '@/lib/expenses';
import {
  Field,
  PrimaryBtn,
  SecondaryBtn,
  ErrorBanner,
  inputBase,
  FileUpload,
} from '@/components/ui';
import type { Expense, ExpenseKind, PayMethod } from '@/lib/types';
import { EXPENSE_LABELS, PAY_METHOD_LABELS } from '@/lib/types';
import { supabase } from '@/lib/supabase';
import { newRequestKey } from '@/lib/request-key';

export const EXPENSE_KINDS: ExpenseKind[] = ['wages', 'meal', 'purchase', 'other', 'rent', 'utility'];

// Turn any thrown value into a readable string.
// Supabase throws plain `{ message, code, hint, details }` objects that don't
// extend `Error`, so `String(e)` gives "[object Object]".
export function extractMessage(e: unknown, fallback = 'Something went wrong'): string {
  if (e == null) return fallback;
  if (typeof e === 'string') return e || fallback;
  if (e instanceof Error) return e.message || fallback;
  if (typeof e === 'object') {
    const obj = e as { message?: unknown; hint?: unknown; details?: unknown; code?: unknown };
    const parts: string[] = [];
    if (typeof obj.message === 'string' && obj.message) parts.push(obj.message);
    if (typeof obj.details === 'string' && obj.details) parts.push(obj.details);
    if (typeof obj.hint    === 'string' && obj.hint)    parts.push(`hint: ${obj.hint}`);
    if (typeof obj.code    === 'string' && obj.code)    parts.push(`(${obj.code})`);
    if (parts.length > 0) return parts.join(' — ');
    try { return JSON.stringify(e); } catch { return fallback; }
  }
  return String(e);
}

// drawer:
//   'locked'   Cashier Pay out button: always paid from the drawer, with a
//              category picker since there are no tabs.
//   'optional' Admin page: a tick box, usable only when a shift is open and
//              the date is today.
//
// editing: an existing entry to correct (Admin page).  The form is filled
// from it and Save updates it.  Whether it was paid from the drawer can't be
// changed here (delete it and add it again instead), and a drawer pay out
// whose shift is already closed keeps its amount, because that shift's cash
// count and Z report are final.  Every change is written to the Activity Log
// with before and after by the expenses_audit trigger.
function numStr(n: number | null | undefined): string {
  return n == null ? '' : String(Number(n));
}

export function ExpenseForm({
  kind: kindProp, date, actorEmail, onSaved, drawer, shiftOpen, isToday, onCancel,
  editing = null, shiftClosed = false,
}: {
  kind: ExpenseKind;
  date: string;
  actorEmail: string | null;
  onSaved: () => void | Promise<void>;
  drawer: 'locked' | 'optional';
  shiftOpen: boolean;
  isToday: boolean;
  onCancel?: () => void;
  editing?: Expense | null;
  shiftClosed?: boolean;
}) {
  const locked = drawer === 'locked';
  const isEdit = !!editing;
  const showKindPicker = locked || isEdit;
  const [pickedKind, setPickedKind]   = useState<ExpenseKind>(editing?.kind ?? kindProp);
  const kind = showKindPicker ? pickedKind : kindProp;
  const canUseDrawer = shiftOpen && isToday;
  const wasDrawer = !!editing?.paid_from_drawer;
  // Ticking "Paid from drawer" while editing: a pay out from the open shift
  // can be unticked (it stops coming off the expected cash); a normal entry
  // can be ticked only if it is dated today and a shift is open (the
  // expenses_drawer trigger links it to that shift).  A pay out from a
  // closed shift stays as it is.  It is the same row either way, so nothing
  // can be counted twice.
  const canToggleDrawer = isEdit ? (wasDrawer ? !shiftClosed : canUseDrawer) : canUseDrawer;
  const [fromDrawer, setFromDrawer]   = useState<boolean>(locked || wasDrawer);
  const paidFromDrawer = locked || (isEdit ? fromDrawer : fromDrawer && canUseDrawer);
  // A closed shift's pay out keeps its amount (its cash count is final).
  const amountLocked = isEdit && !!editing?.paid_from_drawer && shiftClosed;
  // One key per pay out the user means to save, so a double tap or a retry
  // after Wi-Fi drops saves it once.  Renewed after each successful save.
  const requestKey = useRef<string>(newRequestKey());
  const [amount, setAmount]           = useState<string>(editing ? Number(editing.amount).toFixed(2) : '');
  const [description, setDescription] = useState<string>(editing?.description ?? '');
  const [supplier, setSupplier]       = useState<string>(editing?.supplier ?? '');
  const [payMethod, setPayMethod]     = useState<PayMethod>((editing?.payment_method as PayMethod) ?? 'cash');
  const [note, setNote]               = useState<string>(editing?.note ?? '');
  // Wages-specific — just a plain text name field now, no staff dropdown.
  const [staffName, setStaffName]     = useState<string>(editing?.staff_name ?? '');
  const [hours, setHours]             = useState<string>(numStr(editing?.hours));
  const [normalWage, setNormalWage]   = useState<string>(numStr(editing?.normal_wage));
  const [otAmount, setOtAmount]       = useState<string>(numStr(editing?.ot_amount));
  const [otherAmount, setOtherAmount] = useState<string>(numStr(editing?.other_amount));
  // Receipt upload
  const [receiptFile, setReceiptFile] = useState<File | null>(null);

  const [busy, setBusy]               = useState(false);
  const [err, setErr]                 = useState<string | null>(null);

  // For wages, keep the amount in sync with the sum of the parts so the
  // owner can see the total wage as they type each component.
  // When editing an old wage entry saved without the parts, leave its
  // amount alone (and typeable) instead of blanking it.
  const wagePartsTotal =
    (Number(normalWage) || 0) + (Number(otAmount) || 0) + (Number(otherAmount) || 0);
  const amountFromParts = kind === 'wages' && !amountLocked && (!isEdit || wagePartsTotal > 0);
  useEffect(() => {
    if (!amountFromParts) return;
    setAmount(wagePartsTotal ? wagePartsTotal.toFixed(2) : '');
  }, [amountFromParts, wagePartsTotal]);

  function reset() {
    setAmount('');
    setDescription('');
    setSupplier('');
    setPayMethod('cash');
    setNote('');
    setStaffName('');
    setHours('');
    setNormalWage('');
    setOtAmount('');
    setOtherAmount('');
    setReceiptFile(null);
    if (!locked) setFromDrawer(false);
  }

  async function uploadReceipt(): Promise<string | null> {
    if (!receiptFile) return null;
    const ext = receiptFile.name.split('.').pop() ?? 'jpg';
    const path = `${date}/${kind}/${Date.now()}.${ext}`;
    const { error } = await supabase.storage
      .from('expense-receipts')
      .upload(path, receiptFile, { upsert: false, contentType: receiptFile.type });
    if (error) {
      // Supabase storage errors are plain objects — wrap so the UI shows
      // a readable message, not "[object Object]".
      const msg = (error as { message?: string })?.message
        ?? 'Failed to upload receipt (is the "expense-receipts" bucket created?)';
      throw new Error(msg);
    }
    const { data } = supabase.storage.from('expense-receipts').getPublicUrl(path);
    return data.publicUrl;
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const amt = Number(amount);
      if (!amt || amt <= 0) throw new Error('Enter an amount greater than 0');

      // For wages, require a name
      if (kind === 'wages' && !staffName.trim()) throw new Error('Enter a staff name');

      if (paidFromDrawer && !shiftOpen && !isEdit) {
        throw new Error('No shift is open. Open a shift on the Cashier screen first.');
      }
      if (paidFromDrawer && kind !== 'wages' && !description.trim() && !supplier.trim()) {
        throw new Error('Say what the money is for');
      }

      if (editing) {
        const newReceipt = await uploadReceipt();
        await updateExpense(editing.id, {
          kind,
          ...(amountLocked ? {} : { amount: Math.round(amt * 100) / 100 }),
          payment_method: paidFromDrawer ? 'cash' : payMethod,
          ...(paidFromDrawer !== wasDrawer ? { paid_from_drawer: paidFromDrawer } : {}),
          description: description.trim() || null,
          supplier: kind === 'purchase' ? supplier.trim() || null : null,
          staff_name: kind === 'wages' ? staffName.trim() : null,
          hours: kind === 'wages' && hours ? Number(hours) : null,
          normal_wage: kind === 'wages' && normalWage ? Number(normalWage) : null,
          ot_amount: kind === 'wages' && otAmount ? Number(otAmount) : null,
          other_amount: kind === 'wages' && otherAmount ? Number(otherAmount) : null,
          note: note.trim() || null,
          receipt_url: newReceipt ?? editing.receipt_url,
        });
        await onSaved();
        return;
      }

      const receiptUrl = await uploadReceipt();

      if (paidFromDrawer) {
        const { error } = await supabase.rpc('record_pay_out', {
          p_amount: amt,
          p_kind: kind,
          p_description: description.trim() || null,
          p_supplier: kind === 'purchase' ? supplier.trim() || null : null,
          p_staff_name: kind === 'wages' ? staffName.trim() : null,
          p_note: note.trim() || null,
          p_receipt_url: receiptUrl,
          p_client_ref: requestKey.current,
          p_hours: kind === 'wages' && hours ? Number(hours) : null,
          p_normal_wage: kind === 'wages' && normalWage ? Number(normalWage) : null,
          p_ot_amount: kind === 'wages' && otAmount ? Number(otAmount) : null,
          p_other_amount: kind === 'wages' && otherAmount ? Number(otherAmount) : null,
        });
        if (error) throw error;
        requestKey.current = newRequestKey();
        reset();
        await onSaved();
        return;
      }

      await insertExpense({
        kind,
        business_date: date,
        amount: amt,
        payment_method: payMethod,
        description: description || null,
        supplier: kind === 'purchase' ? supplier || null : null,
        receipt_url: receiptUrl,
        staff_name: kind === 'wages' ? staffName.trim() : null,
        hours: kind === 'wages' && hours ? Number(hours) : null,
        normal_wage: kind === 'wages' && normalWage ? Number(normalWage) : null,
        ot_amount: kind === 'wages' && otAmount ? Number(otAmount) : null,
        other_amount: kind === 'wages' && otherAmount ? Number(otherAmount) : null,
        note: note || null,
        created_by: actorEmail,
      });
      reset();
      await onSaved();
    } catch (e: unknown) {
      setErr(extractMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit}>
      {err && <ErrorBanner>{err}</ErrorBanner>}

      {showKindPicker && (
        <Field label="Category">
          <div className="grid grid-cols-3 gap-2">
            {EXPENSE_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setPickedKind(k)}
                className={`rounded-xl border px-2 py-2 text-xs font-semibold text-left transition ${
                  kind === k
                    ? 'bg-[var(--brand-50)] border-[var(--brand-500)] text-[var(--brand-700)]'
                    : 'bg-white border-[var(--ink-200)] text-[var(--ink-700)] hover:border-[var(--brand-200)]'
                }`}
              >
                <span className="mr-1">{EXPENSE_LABELS[k].emoji}</span>
                {EXPENSE_LABELS[k].label}
              </button>
            ))}
          </div>
        </Field>
      )}

      {/* ------- Wages: staff name + hours + parts breakdown ------- */}
      {kind === 'wages' && (
        <>
          <Field label="Staff name">
            <input
              type="text"
              value={staffName}
              onChange={(e) => setStaffName(e.target.value)}
              className={inputBase}
              placeholder="e.g. Ah Hock"
              required
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Hours">
              <input
                type="number" step="0.25" min={0}
                value={hours}
                onChange={(e) => setHours(e.target.value)}
                className={inputBase}
                placeholder="8"
              />
            </Field>
            <Field label="Base wage (RM)">
              <input
                type="number" step="0.01" min={0}
                value={normalWage}
                onChange={(e) => setNormalWage(e.target.value)}
                className={inputBase}
                placeholder="80.00"
              />
            </Field>
            <Field label="OT (RM)">
              <input
                type="number" step="0.01" min={0}
                value={otAmount}
                onChange={(e) => setOtAmount(e.target.value)}
                className={inputBase}
                placeholder="0"
              />
            </Field>
            <Field label="Other (RM)">
              <input
                type="number" step="0.01" min={0}
                value={otherAmount}
                onChange={(e) => setOtherAmount(e.target.value)}
                className={inputBase}
                placeholder="0"
              />
            </Field>
          </div>
        </>
      )}

      {/* ------- Purchase: supplier + description ------- */}
      {kind === 'purchase' && (
        <>
          <Field label="Supplier">
            <input
              type="text"
              value={supplier}
              onChange={(e) => setSupplier(e.target.value)}
              className={inputBase}
              placeholder="e.g. Market, Uncle Lim, ABC Foods"
            />
          </Field>
          <Field label="Description" hint="Optional label — meat, seafood, vegetables, oil, packaging, etc.">
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className={inputBase}
              placeholder="e.g. Pork + Shrimp"
            />
          </Field>
        </>
      )}

      {/* ------- Other / Rent / Utility / Meal: single description ------- */}
      {(kind === 'other' || kind === 'rent' || kind === 'utility' || kind === 'meal') && (
        <Field label="Description">
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className={inputBase}
            placeholder={
              kind === 'meal'    ? 'e.g. 8 staff meals'
              : kind === 'rent'  ? 'e.g. September rent'
              : kind === 'utility' ? 'e.g. TNB July bill'
              : 'e.g. cleaning, packaging, transport'
            }
          />
        </Field>
      )}

      {/* ------- Amount (auto-calculated for wages) ------- */}
      <Field label="Amount (RM)">
        <input
          type="number" step="0.01" min={0}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className={`${inputBase} ${amountLocked ? 'opacity-60' : ''}`}
          readOnly={amountFromParts || amountLocked}
          required
        />
      </Field>
      {amountLocked && (
        <p className="text-xs text-[var(--ink-500)] -mt-2 mb-3">
          This pay out&apos;s shift is closed, so its amount can&apos;t change. Fix the other details here.
        </p>
      )}

      {!locked && (
        <label
          className={`flex items-start gap-3 rounded-xl border p-3 mb-3 ${
            canToggleDrawer
              ? 'border-[var(--ink-200)] bg-white cursor-pointer'
              : 'border-[var(--ink-100)] bg-[var(--cream-100)] opacity-70'
          }`}
        >
          <input
            type="checkbox"
            className="mt-1 w-5 h-5 accent-[var(--brand-600)]"
            checked={paidFromDrawer}
            disabled={!canToggleDrawer}
            onChange={(e) => setFromDrawer(e.target.checked)}
          />
          <span>
            <span className="block font-semibold text-[var(--ink-900)]">💵 Paid from drawer</span>
            <span className="block text-xs text-[var(--ink-500)]">
              {isEdit && wasDrawer && shiftClosed
                ? "This pay out's shift is closed, so this can't change."
                : isEdit && wasDrawer && !paidFromDrawer
                ? 'Unticked: this RM amount will no longer come off the expected cash in the drawer.'
                : isEdit && wasDrawer
                ? 'Comes off the expected cash for this shift. Untick if it was not taken from the drawer.'
                : isEdit && paidFromDrawer
                ? 'Ticked: this amount will come off the expected cash for the open shift.'
                : canUseDrawer
                ? 'Cash taken out of the till during this shift. It comes off the expected cash when the shift closes.'
                : !isToday
                ? 'Only for today. Switch the date back to today to pay out from the drawer.'
                : 'No shift is open. Open a shift on the Cashier screen to pay out from the drawer.'}
            </span>
          </span>
        </label>
      )}

      {paidFromDrawer ? (!isEdit &&
        <p className="text-xs text-[var(--ink-500)] mb-3">
          Paid in cash from the drawer, dated today, and linked to the open shift.
        </p>
      ) : (
        <Field label="Payment method">
        <select
          value={payMethod}
          onChange={(e) => setPayMethod(e.target.value as PayMethod)}
          className={inputBase}
        >
          {(Object.keys(PAY_METHOD_LABELS) as PayMethod[]).map((m) => (
            <option key={m} value={m}>
              {PAY_METHOD_LABELS[m].emoji} {PAY_METHOD_LABELS[m].label}
            </option>
          ))}
        </select>
      </Field>
      )}

      <Field label="Note" hint="Optional">
        <input
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          className={inputBase}
        />
      </Field>

      <FileUpload
        label={editing?.receipt_url ? 'Replace receipt photo' : 'Receipt photo'}
        hint={editing?.receipt_url ? 'Optional — leave empty to keep the current receipt' : 'Optional — JPG/PNG/PDF, max 8 MB'}
        accept="image/*,application/pdf"
        file={receiptFile}
        onChange={setReceiptFile}
        buttonText="Upload receipt photo"
        icon="🧾"
      />

      <div className="grid grid-cols-2 gap-3 mt-4">
        {onCancel
          ? <SecondaryBtn onClick={onCancel} disabled={busy}>Cancel</SecondaryBtn>
          : <SecondaryBtn onClick={reset}>Clear</SecondaryBtn>}
        <PrimaryBtn type="submit" disabled={busy}>
          {busy ? 'Saving…' : isEdit ? 'Save changes' : paidFromDrawer ? 'Pay out' : 'Save'}
        </PrimaryBtn>
      </div>
    </form>
  );
}
