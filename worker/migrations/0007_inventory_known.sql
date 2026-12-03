-- ============================================================
-- 0007 — unknown inventory stays unknown
--
-- `inv` is NOT NULL DEFAULT 0, so a blank inventory cell used to come back
-- as 0 and could read as "out of stock". inv_known records whether the
-- figure was reported: 0 = not reported (inv is then a placeholder 0 and is
-- read back as null), 1 = reported. NULL on rows stored before this
-- migration, which are read as before.
-- ============================================================
ALTER TABLE report_rows ADD COLUMN inv_known INTEGER;
