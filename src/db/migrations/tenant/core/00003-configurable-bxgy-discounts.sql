ALTER TABLE "{SCHEMA}".pos_discounts
  ADD COLUMN IF NOT EXISTS reward_product_id UUID
    REFERENCES "{SCHEMA}".products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS free_quantity INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS per_user_limit INT;

ALTER TABLE "{SCHEMA}".pos_discounts
  DROP CONSTRAINT IF EXISTS pos_discounts_applies_to_check;

ALTER TABLE "{SCHEMA}".pos_discounts
  ADD CONSTRAINT pos_discounts_applies_to_check
  CHECK (applies_to IN ('order', 'product', 'category', 'products_list'));
