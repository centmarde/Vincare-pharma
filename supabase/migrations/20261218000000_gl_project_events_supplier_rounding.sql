-- gl_project_events: book supplier rounding adjustments (20261218).
--
-- ⚠️ BUILT FROM 20261207000000_gl_project_events_delivery_cost_fixes.sql (applied
-- 2026-12-09). Before applying, confirm the live definition matches it:
--     select md5(prosrc), length(prosrc) from pg_proc where proname = 'gl_project_events';
-- expected: dd3edb2b14eb9ed66aff97ffb8512a67 | 23855
--      (LF: 8a7ed2feb568e49340fcdb65b336fb99 | 23406)
-- If it does not match, STOP — the live function is newer than this file.
-- Everything below is that function with the supplier-payment loop changed,
-- marked CHANGED (20261218 supplier rounding).
--
-- WHAT CHANGED
-- Suppliers often round their bill to the nearest 10 / 100, so the cheque
-- differs from the canvassed total. Recording such a voucher can now settle
-- the difference: besides the payment itself, the app writes one extra
-- supplier_payment row with payment_method = 'supplier_rounding', no cash
-- account, and total_amount = billed balance − cheque (signed):
--   > 0  the supplier billed LESS than the system (we paid less):
--          DR 2010 Accounts Payable / CR 1040 Inventory
--   < 0  the supplier billed MORE (we paid more):
--          DR 1040 Inventory / CR 2010 Accounts Payable
-- 1040 is the accountant's choice: the supplier's bill is the true cost of the
-- goods. No cash moves. Before this change such a row would have been booked
-- as cash paid out (DR 2010 / CR 1020), so APPLY THIS BEFORE the app change
-- that writes them is deployed.
--
-- Nothing already booked changes: a payment that has an entry is skipped.

create or replace function public.gl_project_events(
  p_from date default null,
  p_to   date default null
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_from date := coalesce(p_from, date '1970-01-01');
  v_to   date := coalesce(p_to, current_date);
  v_posted int := 0;
  r record;
  v_cogs numeric;
  v_cash text;
  v_subtotal numeric;
  v_lines jsonb;
  v_debit_acct text;
  v_orig_id bigint;
begin
  perform pg_advisory_xact_lock(hashtext('gl_project_events'));

  -- POS sale (completed, not voided): DR Cash / CR Revenue [+ DR COGS / CR Inventory]
  for r in
    select t.id, t.created_at, t.total_amount, d.payment_method, d.voided_at
    from transactions t
    left join pos_sale_details d on d.transaction_id = t.id
    where t.transaction_type = 'sale' and t.status = 'completed'
      and t.created_at::date between v_from and v_to
  loop
    if r.voided_at is not null then continue; end if;
    if exists (select 1 from journal_entries where reference_type='sales_invoice' and reference_id=r.id) then continue; end if;
    begin
      v_cogs := gl_sum_cost(r.id, 'qty', false);
      -- ── CHANGED ─────────────────────────────────────────────────────────
      -- 'customer_credit' means goods issued against a return, settled by the
      -- credit that return created. Debiting 2065 clears that obligation; the
      -- old else-branch would have debited 1020 and invented a bank deposit.
      v_cash := case
        when r.payment_method = 'customer_credit' then '2065'
        -- CHANGED (20261019): a sale charged to a customer account takes no
        -- money; it is owed. DR 1030 Accounts Receivable, settled later by its
        -- collections (DR cash / CR 1030, the collections loop below).
        when r.payment_method = 'on_account' then '1030'
        when r.payment_method in ('cash','petty_cash') then '1010'
        else '1020'
      end;
      -- ── END CHANGED ─────────────────────────────────────────────────────
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code', v_cash, 'debit', coalesce(r.total_amount,0), 'credit', 0),
        jsonb_build_object('account_code', '4010', 'debit', 0, 'credit', coalesce(r.total_amount,0))
      );
      if v_cogs > 0 then
        v_lines := v_lines
          || jsonb_build_object('account_code','5010','debit',v_cogs,'credit',0)
          || jsonb_build_object('account_code','1040','debit',0,'credit',v_cogs);
      end if;
      perform gl_post_entry(r.created_at::date, 'sales_invoice', r.id, 'POS sale', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: POS sale % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- POS void: reverse the sale's entry
  for r in
    select t.id, d.voided_at
    from transactions t
    join pos_sale_details d on d.transaction_id = t.id
    where t.transaction_type = 'sale' and d.voided_at is not null
      and d.voided_at::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='sales_return' and reference_id=r.id) then continue; end if;
    select id into v_orig_id from journal_entries
      where reference_type='sales_invoice' and reference_id=r.id and status='posted' limit 1;
    if v_orig_id is null then continue; end if;
    if gl_reverse_entry(v_orig_id, null, 'sales_return', r.id) is not null then v_posted := v_posted + 1; end if;
  end loop;

  -- Ethical order (not cancelled): DR AR / CR Revenue [+ discount] [+ COGS]
  -- NOTE: the rebate is deliberately NOT booked here. Under the payout-workflow
  -- model (see 20260717000003) the rebate is separate cash, accrued (DR 6030 /
  -- CR 2020) by ethicalData.recordCollection only when the order is PAID IN FULL,
  -- and settled (DR 2020 / CR cash) by payRebate. Booking it at invoice time too
  -- double-counted 6030 and overstated 4010 revenue.
  for r in
    -- CHANGED (20260929): drafts are excluded — a draft is still being
    -- haggled, has no EO number, has moved no stock, and is not a sale yet.
    -- And the invoice is dated when it was INVOICED (approved_at, stamped by
    -- confirmDraft), not when the draft was started; created_at stays the
    -- fallback for orders invoiced before drafts existed.
    select t.id, coalesce(t.approved_at, t.created_at) as created_at, t.total_amount, d.discount_amount
    from transactions t
    left join ethical_details d on d.transaction_id = t.id
    where t.transaction_type = 'ethical_order' and t.status not in ('cancelled', 'draft')
      and coalesce(t.approved_at, t.created_at)::date between v_from and v_to
  loop
    -- CHANGED (20261015): skip only a LIVE invoice entry. An invoice reversed by
    -- "unapprove" (order back to draft) must be booked again when the order is
    -- re-invoiced; the reversal itself carries the same reference, so it is
    -- excluded by reverses_entry.
    if exists (select 1 from journal_entries where reference_type='sales_invoice' and reference_id=r.id
               and status='posted' and reverses_entry is null) then continue; end if;
    begin
      v_subtotal := coalesce(r.total_amount,0) + coalesce(r.discount_amount,0);
      v_cogs := gl_sum_cost(r.id, 'qty', false);
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code','1030','debit',coalesce(r.total_amount,0),'credit',0),
        jsonb_build_object('account_code','4010','debit',0,'credit',v_subtotal)
      );
      if coalesce(r.discount_amount,0) > 0 then
        -- CHANGED (20261011): discount is contra-revenue, 4040 Sales Discounts, not 6020.
        v_lines := v_lines || jsonb_build_object('account_code','4040','debit',r.discount_amount,'credit',0);
      end if;
      if v_cogs > 0 then
        v_lines := v_lines
          || jsonb_build_object('account_code','5010','debit',v_cogs,'credit',0)
          || jsonb_build_object('account_code','1040','debit',0,'credit',v_cogs);
      end if;
      perform gl_post_entry(r.created_at::date, 'sales_invoice', r.id, 'Ethical order invoice', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: ethical order % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- Ethical order cancellation: reverse the invoice
  for r in
    select t.id, coalesce(t.updated_at, t.created_at) as event_at
    from transactions t
    where t.transaction_type = 'ethical_order' and t.status = 'cancelled'
      and coalesce(t.updated_at, t.created_at)::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='sales_return' and reference_id=r.id) then continue; end if;
    -- CHANGED (20261015): the live invoice only, never an unapprove reversal
    -- (also 'sales_invoice', also posted) — reversing that would re-book the sale.
    select id into v_orig_id from journal_entries
      where reference_type='sales_invoice' and reference_id=r.id and status='posted'
        and reverses_entry is null limit 1;
    if v_orig_id is null then continue; end if;
    if gl_reverse_entry(v_orig_id, null, 'sales_return', r.id) is not null then v_posted := v_posted + 1; end if;
  end loop;

  -- Collections: DR Cash / CR AR
  -- Voided collections are skipped, not booked-then-reversed: a collection
  -- voided before its first projection was never in the ledger, so there is
  -- nothing to reverse and the change-request void path already returned ok.
  for r in
    select c.id, c.created_at, c.amount, c.payment_method, c.cash_account_id
    from collections c
    where c.voided_at is null
      and c.created_at::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='collection' and reference_id=r.id) then continue; end if;
    begin
      -- The account the payment was actually deposited into decides the GL
      -- cash account. The old payment_method guess could not distinguish one
      -- bank account from another (a BDO transfer and a GCash payment both
      -- landed in 1020), which made reconciling 1020 impossible. Collections
      -- recorded before collections.cash_account_id existed have no account,
      -- so they keep the legacy guess.
      -- CHANGED (20261012): the account's own GL link, via gl_cash_account_code.
      -- CHANGED (20261023 return credit): returned goods settling the bill are
      -- not money — they use up the credit the return put in 2065.
      -- CHANGED (20261024 credit memo): an allowance credit memo reduces
      -- revenue, not cash.
      v_cash := case
        when r.payment_method = 'return_credit' then '2065'
        when r.payment_method = 'credit_memo' then '4020'
        -- CHANGED (20261117 payment discount): a discount given at payment
        -- settles the bill without money — contra-revenue, not cash.
        when r.payment_method = 'payment_discount' then '4040'
        else coalesce(
          gl_cash_account_code(r.cash_account_id),
          case when r.payment_method in ('cash','petty_cash') then '1010' else '1020' end
        )
      end;
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code', v_cash, 'debit', coalesce(r.amount,0), 'credit', 0),
        jsonb_build_object('account_code', '1030', 'debit', 0, 'credit', coalesce(r.amount,0))
      );
      perform gl_post_entry(r.created_at::date, 'collection', r.id,
        case r.payment_method
          when 'return_credit' then 'Returned goods credit'
          when 'credit_memo' then 'Credit memo'
          when 'payment_discount' then 'Discount given at payment'
          else 'Collection received' end,
        v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: collection % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- In-house order delivered/paid/partial (partial = delivered, first payment
  -- was less than total — a payment sub-state, not a delivery sub-state; see
  -- header note): DR AR / CR Revenue [+ COGS from actual delivered qty]
  for r in
    select t.id, coalesce(t.updated_at, t.created_at) as event_at, t.total_amount
    from transactions t
    where t.transaction_type = 'inhouse_order' and t.status in ('delivered','paid','partial')
      and coalesce(t.updated_at, t.created_at)::date between v_from and v_to
      -- CHANGED (20261205 per delivery): an order with delivery receipts books
      -- receipt by receipt (next loop). This one is left for the imported
      -- orders, delivered before receipts existed.
      and not exists (select 1 from delivery_receipts dr where dr.order_id = t.id)
  loop
    if exists (select 1 from journal_entries where reference_type='sales_invoice' and reference_id=r.id) then continue; end if;
    begin
      v_cogs := gl_sum_cost(r.id, 'delivered_qty', true);
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code','1030','debit',coalesce(r.total_amount,0),'credit',0),
        jsonb_build_object('account_code','4010','debit',0,'credit',coalesce(r.total_amount,0))
      );
      if v_cogs > 0 then
        v_lines := v_lines
          || jsonb_build_object('account_code','5010','debit',v_cogs,'credit',0)
          || jsonb_build_object('account_code','1040','debit',0,'credit',v_cogs);
      end if;
      perform gl_post_entry(r.event_at::date, 'sales_invoice', r.id, 'In-house order delivered', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: in-house order % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- ── NEW (20261205 per delivery) ──────────────────────────────────────────
  -- In-house delivery receipt: DR AR / CR Revenue [+ COGS] for what THIS
  -- receipt delivered, on the receipt's own date. Not gated on the order's
  -- status: goods that went out were sold whether or not the rest follows.
  for r in
    select dr.id, dr.order_id, dr.dr_no, dr.created_at,
           coalesce((select sum(dri.line_total) from delivery_receipt_items dri
                     where dri.delivery_receipt_id = dr.id), 0) as amount
    from delivery_receipts dr
    join transactions t on t.id = dr.order_id and t.transaction_type = 'inhouse_order'
    where dr.source = 'inhouse_order'
      and dr.created_at::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='delivery_receipt' and reference_id=r.id) then continue; end if;
    -- Booked whole already (the loop above, before this change): that entry
    -- carries this receipt's value.
    if exists (select 1 from journal_entries where reference_type='sales_invoice' and reference_id=r.order_id
               and status='posted' and reverses_entry is null) then continue; end if;
    begin
      -- CHANGED (20261207 delivery cost): cost first — the receipt line's own
      -- order line when it records one (order_item_id, schema 20261209), else
      -- matched by product AND unit price, then product alone, then the product's cost.
      select coalesce(sum(dri.qty * coalesce(
               (select ti.cost_price from transaction_items ti
                 where ti.id = dri.order_item_id and ti.cost_price is not null),
               (select ti.cost_price from transaction_items ti
                 where ti.transaction_id = r.order_id and ti.product_id = dri.product_id
                   and ti.unit_price is not distinct from dri.unit_price
                   and ti.cost_price is not null
                 order by ti.id limit 1),
               (select ti.cost_price from transaction_items ti
                 where ti.transaction_id = r.order_id and ti.product_id = dri.product_id
                   and ti.cost_price is not null
                 order by ti.id limit 1),
               p.cost_price, 0)), 0)
        into v_cogs
      from delivery_receipt_items dri
      left join products p on p.id = dri.product_id
      where dri.delivery_receipt_id = r.id;
      -- CHANGED (20261207 delivery cost): skipped only when there is neither a
      -- value nor a cost to book — a free-goods receipt still moves its cost.
      if r.amount <= 0 and v_cogs <= 0 then continue; end if;
      v_lines := '[]'::jsonb;
      if r.amount > 0 then
        v_lines := jsonb_build_array(
          jsonb_build_object('account_code','1030','debit',r.amount,'credit',0),
          jsonb_build_object('account_code','4010','debit',0,'credit',r.amount)
        );
      end if;
      if v_cogs > 0 then
        v_lines := v_lines
          || jsonb_build_object('account_code','5010','debit',v_cogs,'credit',0)
          || jsonb_build_object('account_code','1040','debit',0,'credit',v_cogs);
      end if;
      perform gl_post_entry(r.created_at::date, 'delivery_receipt', r.id,
        'In-house delivery ' || coalesce(r.dr_no, '#' || r.id), v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: in-house delivery receipt % failed: %', r.id, sqlerrm;
    end;
  end loop;
  -- ── END NEW ──────────────────────────────────────────────────────────────

  -- ── NEW ──────────────────────────────────────────────────────────────────
  -- Customer return: DR 4020 / CR 2065 [+ DR 1040 / CR 5010 for 'good' lines]
  --
  -- reference_type is 'goods_return', NOT 'sales_return' — see the header.
  --
  -- The credit is held in 2065 Customer Credits rather than against AR so that
  -- the same entry is correct for a cash walk-in and a credit customer alike.
  -- Crediting 1030 for a walk-in would break the rule that the AR control
  -- account equals the sum of its open sub-ledger documents, since there is no
  -- sub-ledger row to carry it. The replacement goods clear 2065.
  --
  -- gl_sum_return_cost counts ONLY lines whose return_condition is 'good'.
  -- Expired and broken goods get no inventory debit and no write-off either:
  -- their cost left inventory at the original sale and already sits in 5010.
  for r in
    select t.id, t.created_at, t.total_amount
    from transactions t
    where t.transaction_type = 'sales_return'
      and coalesce(t.status, '') <> 'voided'
      and t.created_at::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='goods_return' and reference_id=r.id) then continue; end if;
    begin
      v_cogs := gl_sum_return_cost(r.id);
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code','4020','debit',coalesce(r.total_amount,0),'credit',0),
        jsonb_build_object('account_code','2065','debit',0,'credit',coalesce(r.total_amount,0))
      );
      if v_cogs > 0 then
        v_lines := v_lines
          || jsonb_build_object('account_code','1040','debit',v_cogs,'credit',0)
          || jsonb_build_object('account_code','5010','debit',0,'credit',v_cogs);
      end if;
      perform gl_post_entry(r.created_at::date, 'goods_return', r.id, 'Customer return', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: return % failed: %', r.id, sqlerrm;
    end;
  end loop;
  -- ── END NEW ──────────────────────────────────────────────────────────────

  -- Stock-in received: DR Inventory / CR AP
  for r in
    select t.id, coalesce(t.updated_at, t.created_at) as event_at, t.total_amount
    from transactions t
    where t.transaction_type = 'stock_in' and t.status <> 'voided'
      and coalesce(t.updated_at, t.created_at)::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='purchase_invoice' and reference_id=r.id) then continue; end if;
    begin
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code','1040','debit',coalesce(r.total_amount,0),'credit',0),
        jsonb_build_object('account_code','2010','debit',0,'credit',coalesce(r.total_amount,0))
      );
      perform gl_post_entry(r.event_at::date, 'purchase_invoice', r.id, 'Stock received', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: stock-in % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- Supplier payment: DR AP / CR Cash
  for r in
    select t.id, coalesce(t.paid_at, t.created_at) as event_at, t.total_amount, t.cash_account_id, ca.account_type,
           t.payment_method
    from transactions t
    left join cash_accounts ca on ca.id = t.cash_account_id
    where t.transaction_type = 'supplier_payment' and t.status <> 'voided'
      and coalesce(t.paid_at, t.created_at)::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='disbursement' and reference_id=r.id) then continue; end if;
    begin
      -- CHANGED (20261012): the account's own GL link, via gl_cash_account_code.
      v_cash := coalesce(
        gl_cash_account_code(r.cash_account_id),
        case when r.account_type = 'petty_cash' then '1010' else '1020' end
      );
      -- CHANGED (20261218 supplier rounding): a rounding adjustment moves no
      -- cash. It settles the gap between the canvassed total and the bill
      -- the supplier rounded, against Inventory. Signed: > 0 = we paid less.
      if r.payment_method = 'supplier_rounding' then
        if coalesce(r.total_amount, 0) > 0 then
          v_lines := jsonb_build_array(
            jsonb_build_object('account_code','2010','debit',r.total_amount,'credit',0),
            jsonb_build_object('account_code','1040','debit',0,'credit',r.total_amount)
          );
        else
          v_lines := jsonb_build_array(
            jsonb_build_object('account_code','1040','debit',-coalesce(r.total_amount,0),'credit',0),
            jsonb_build_object('account_code','2010','debit',0,'credit',-coalesce(r.total_amount,0))
          );
        end if;
        if coalesce(r.total_amount, 0) <> 0 then
          perform gl_post_entry(r.event_at::date, 'disbursement', r.id, 'Supplier rounding', v_lines, null);
          v_posted := v_posted + 1;
        end if;
      else
        v_lines := jsonb_build_array(
          jsonb_build_object('account_code','2010','debit',coalesce(r.total_amount,0),'credit',0),
          jsonb_build_object('account_code', v_cash, 'debit', 0, 'credit', coalesce(r.total_amount,0))
        );
        perform gl_post_entry(r.event_at::date, 'disbursement', r.id, 'Supplier payment', v_lines, null);
        v_posted := v_posted + 1;
      end if;
    exception when others then
      raise warning 'gl_project_events: supplier payment % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- Expense: DR <category account> / CR <cash account>
  for r in
    select t.id, coalesce(t.paid_at, t.created_at) as event_at, t.total_amount,
           fd.category, t.cash_account_id, ca.account_type
    from transactions t
    left join finance_details fd on fd.transaction_id = t.id
    left join cash_accounts ca on ca.id = t.cash_account_id
    where t.transaction_type = 'expense' and t.status <> 'voided'
      and coalesce(t.paid_at, t.created_at)::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='disbursement' and reference_id=r.id) then continue; end if;
    begin
      -- CHANGED (20261012): the account's own GL link, via gl_cash_account_code.
      -- EXP-2026-004 (paid from a 1050 Revolving Funds account) was booked to
      -- 1010 by the old account_type guess.
      v_cash := coalesce(
        gl_cash_account_code(r.cash_account_id),
        case when r.account_type = 'petty_cash' then '1010' else '1020' end
      );
      -- Confirmed against `accounts`, not trusted: an unknown value must fall
      -- through to the legacy map, not fail gl_post_entry's FK. Map is frozen
      -- -- new accounts are added in Chart of Accounts, not here.
      -- CHANGED (20261023): any account in the chart, not only income-statement
      -- ones. A voucher charged to 1060 / 1080 / 1530 etc. used to fall to 7080.
      v_debit_acct := coalesce(
        (select a.code from accounts a
          where a.code = r.category),
        case r.category
          when 'rent' then '7130' when 'utilities' then '7270' when 'supplies' then '7080'
          when 'maintenance' then '7150' when 'transportation' then '7250'
          when 'taxes_fees' then '7240' when 'taxes_licenses' then '7240'
          when 'representation' then '6040' when 'fuel_lubricants' then '7050'
          when 'labor_services' then '7070' when 'freight_handling' then '5030'
          when 'meals' then '6040'
          else '7080' end);
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code', v_debit_acct, 'debit', coalesce(r.total_amount,0), 'credit', 0),
        jsonb_build_object('account_code', v_cash, 'debit', 0, 'credit', coalesce(r.total_amount,0))
      );
      -- Name the account; otherwise this reads "Expense: 7050".
      perform gl_post_entry(
        r.event_at::date, 'disbursement', r.id,
        'Expense: ' || coalesce(
          (select a.name from accounts a where a.code = v_debit_acct),
          r.category, 'other'),
        v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: expense % failed: %', r.id, sqlerrm;
    end;
  end loop;

  -- Petty-cash replenishment (approved): DR Petty Cash / CR Bank
  for r in
    select t.id, coalesce(t.approved_at, t.created_at) as event_at, t.total_amount,
           t.cash_account_id, t.funding_account_id
    from transactions t
    where t.transaction_type = 'petty_cash_replenishment' and t.status = 'approved'
      and coalesce(t.approved_at, t.created_at)::date between v_from and v_to
  loop
    if exists (select 1 from journal_entries where reference_type='manual' and reference_id=r.id) then continue; end if;
    begin
      -- CHANGED (20261012): was hardcoded DR 1010 / CR 1020. The fund being
      -- topped up and the account paying for it each post to their own GL
      -- account; the old pair stays as the fallback.
      v_lines := jsonb_build_array(
        jsonb_build_object('account_code', coalesce(gl_cash_account_code(r.cash_account_id), '1010'),
          'debit',coalesce(r.total_amount,0),'credit',0),
        jsonb_build_object('account_code', coalesce(gl_cash_account_code(r.funding_account_id), '1020'),
          'debit',0,'credit',coalesce(r.total_amount,0))
      );
      perform gl_post_entry(r.event_at::date, 'manual', r.id, 'Petty cash replenishment', v_lines, null);
      v_posted := v_posted + 1;
    exception when others then
      raise warning 'gl_project_events: petty cash replenishment % failed: %', r.id, sqlerrm;
    end;
  end loop;

  return v_posted;
end
$$;

grant execute on function public.gl_project_events(date, date)
  to anon, authenticated, service_role;
