-- Marking a payment as reconciled no longer requires a UTR / bank reference.
alter table public.bank_credits alter column utr drop not null;
