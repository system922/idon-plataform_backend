# Inventario de columnas declaradas por el provisionador

Fuentes: `provision_business_tenant.sql` (implementaci?n efectiva `provision_business_tenant_legacy`) y `provision_business_tenant_seed.sql`. `provision_business_tenant_structure.sql` es un wrapper que delega en la implementaci?n legacy.

Tablas unicas: **122**; declaraciones `CREATE TABLE IF NOT EXISTS`: **130**. Ocho tablas tienen declaraciones repetidas; las columnas de `inventory_movements`, `recipes` y `raw_materials` coinciden entre sus rutas repetidas (las diferencias de formato/capitalizacion no cambian la definicion).

La creaci?n de las tablas es condicional a `p_modules` seg?n las ramas de la funci?n legacy. El tenant no tiene `tenant_provisioning_manifest`, por lo que su lista efectiva de m?dulos no se pudo recuperar. Este inventario refleja las declaraciones del SQL, no afirma que todas se creen en cada tenant.

## `accounts_payable`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3029

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `invoice_number` | `VARCHAR(50)` |
| `supplier_name` | `VARCHAR(255) NOT NULL` |
| `supplier_id` | `UUID` |
| `amount` | `NUMERIC(10,2) NOT NULL DEFAULT 0` |
| `paid_amount` | `NUMERIC(10,2) DEFAULT 0` |
| `balance` | `NUMERIC(10,2) DEFAULT 0` |
| `issue_date` | `DATE DEFAULT CURRENT_DATE` |
| `due_date` | `DATE NOT NULL` |
| `paid_date` | `DATE` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `type` | `VARCHAR(30) DEFAULT 'purchase'` |
| `description` | `TEXT` |
| `category` | `VARCHAR(100)` |
| `notes` | `TEXT` |
| `branch_id` | `INTEGER` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `accounts_payable_payments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3077

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `payable_id` | `INTEGER NOT NULL REFERENCES %I.accounts_payable(id) ON DELETE CASCADE` |
| `payment_date` | `DATE DEFAULT CURRENT_DATE` |
| `amount` | `NUMERIC(10,2) NOT NULL` |
| `payment_method` | `VARCHAR(50) DEFAULT 'cash'` |
| `reference_number` | `VARCHAR(100)` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `accounts_receivable`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2330

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `order_number` | `VARCHAR(50)` |
| `invoice_number` | `VARCHAR(50)` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `customer_name` | `VARCHAR(255)` |
| `amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `paid_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `balance` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `issue_date` | `DATE DEFAULT CURRENT_DATE` |
| `due_date` | `DATE` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'pending'` |
| `description` | `TEXT` |
| `notes` | `TEXT` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `session_id` | `UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL` |
| `source_type` | `VARCHAR(40)` |
| `source_id` | `UUID` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `appointments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3275

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `service_id` | `UUID NOT NULL REFERENCES %I.services(id) ON DELETE RESTRICT` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `customer_name` | `VARCHAR(255)` |
| `scheduled_for` | `TIMESTAMP NOT NULL` |
| `status` | `VARCHAR(20) DEFAULT 'scheduled'` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `attendance_records`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3321

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `type` | `VARCHAR(20) NOT NULL` |
| `event_time` | `TIMESTAMP NOT NULL` |
| `method` | `VARCHAR(30)` |
| `location` | `VARCHAR(100)` |
| `device_info` | `TEXT` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `audit_logs`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 743

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `table_name` | `VARCHAR(100)` |
| `action` | `VARCHAR(20)` |
| `record_id` | `UUID` |
| `old_values` | `JSONB` |
| `new_values` | `JSONB` |
| `description` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `branches`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 454

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `code` | `VARCHAR(20) NOT NULL UNIQUE` |
| `name` | `VARCHAR(150) NOT NULL` |
| `address` | `TEXT` |
| `phone` | `VARCHAR(50)` |
| `sri_establishment_code` | `VARCHAR(3)` |
| `active` | `BOOLEAN NOT NULL DEFAULT TRUE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `business_profile`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 431

| Columna | Declaraci?n |
|---|---|
| `id` | `INT PRIMARY KEY DEFAULT 1` |
| `legal_name` | `VARCHAR(255) NOT NULL` |
| `tax_id` | `VARCHAR(50)` |
| `email` | `VARCHAR(255)` |
| `phone` | `VARCHAR(20)` |
| `address` | `TEXT` |
| `city` | `VARCHAR(100)` |
| `province` | `VARCHAR(100)` |
| `establishment_code` | `VARCHAR(20)` |
| `emission_point_code` | `VARCHAR(20)` |
| `sri_environment` | `VARCHAR(20) DEFAULT 'test'` |
| `invoice_sequences` | `JSONB DEFAULT '{}'::jsonb` |
| `logo_url` | `VARCHAR(500)` |
| `website` | `VARCHAR(255)` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `cash_register_closing`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1610

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `closing_user_id` | `UUID NOT NULL` |
| `closing_date` | `DATE NOT NULL` |
| `closing_time` | `TIME NOT NULL DEFAULT CURRENT_TIME` |
| `journey_id` | `UUID REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `cash_counted` | `NUMERIC(14,2) NOT NULL` |
| `cash_system` | `NUMERIC(14,2) NOT NULL` |
| `diff_cash` | `NUMERIC(14,2) NOT NULL` |
| `transfer_counted` | `NUMERIC(14,2) NOT NULL` |
| `transfer_system` | `NUMERIC(14,2) NOT NULL` |
| `diff_transfer` | `NUMERIC(14,2) NOT NULL` |
| `card_counted` | `NUMERIC(14,2) NOT NULL` |
| `card_system` | `NUMERIC(14,2) NOT NULL` |
| `diff_card` | `NUMERIC(14,2) NOT NULL` |
| `orders_counted` | `INT NOT NULL` |
| `orders_system` | `INT NOT NULL` |
| `diff_orders` | `INT NOT NULL` |
| `extras` | `JSONB` |
| `expenses_total` | `NUMERIC(14,2) NOT NULL` |
| `total_counted` | `NUMERIC(14,2) NOT NULL` |
| `total_system` | `NUMERIC(14,2) NOT NULL` |
| `diff_total` | `NUMERIC(14,2) NOT NULL` |
| `net_system` | `NUMERIC(14,2) NOT NULL` |
| `net_counted` | `NUMERIC(14,2) NOT NULL` |
| `diff_net` | `NUMERIC(14,2) NOT NULL` |
| `remarks` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `cash_register_journal_participants`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1649

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `journal_id` | `UUID NOT NULL REFERENCES %I.cash_register_journals(id) ON DELETE CASCADE` |
| `closing_id` | `INTEGER REFERENCES %I.cash_register_closing(id) ON DELETE SET NULL` |
| `session_id` | `UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE RESTRICT` |
| `opened_by` | `UUID` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'closed', 'failed', 'excluded'))` |
| `closing_snapshot` | `JSONB` |
| `completed_at` | `TIMESTAMPTZ` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `cash_register_journals`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1485

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `journey_date` | `DATE NOT NULL` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed'))` |
| `roster` | `JSONB NOT NULL DEFAULT '[]'::jsonb` |
| `snapshot` | `JSONB` |
| `idempotency_key` | `VARCHAR(100)` |
| `started_at` | `TIMESTAMPTZ` |
| `completed_at` | `TIMESTAMPTZ` |
| `failed_at` | `TIMESTAMPTZ` |
| `error_message` | `TEXT` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `cash_register_openings`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1512

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `user_id` | `UUID NOT NULL` |
| `date` | `DATE NOT NULL` |
| `journey_id` | `UUID REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL` |
| `moneda_001` | `INT NOT NULL DEFAULT 0` |
| `moneda_005` | `INT NOT NULL DEFAULT 0` |
| `moneda_010` | `INT NOT NULL DEFAULT 0` |
| `moneda_025` | `INT NOT NULL DEFAULT 0` |
| `moneda_050` | `INT NOT NULL DEFAULT 0` |
| `moneda_100` | `INT NOT NULL DEFAULT 0` |
| `billete_1` | `INT NOT NULL DEFAULT 0` |
| `billete_5` | `INT NOT NULL DEFAULT 0` |
| `billete_10` | `INT NOT NULL DEFAULT 0` |
| `billete_20` | `INT NOT NULL DEFAULT 0` |
| `billete_50` | `INT NOT NULL DEFAULT 0` |
| `billete_100` | `INT NOT NULL DEFAULT 0` |
| `total_efectivo` | `NUMERIC(14,2) NOT NULL DEFAULT 0` |
| `monto_banca` | `NUMERIC(14,2) NOT NULL DEFAULT 0` |
| `total_inicial` | `NUMERIC(14,2) NOT NULL DEFAULT 0` |
| `observaciones` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |

## `cash_register_sessions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1543

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `journey_id` | `UUID REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE` |
| `emission_point_id` | `INTEGER NOT NULL REFERENCES %I.emission_points(id) ON DELETE RESTRICT` |
| `opened_by` | `UUID NOT NULL` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed'))` |
| `opening_amount` | `NUMERIC(14,2) NOT NULL DEFAULT 0` |
| `opening_note` | `TEXT` |
| `opened_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `closed_at` | `TIMESTAMPTZ` |
| `closing_amount` | `NUMERIC(14,2)` |
| `closing_note` | `TEXT` |

## `categories`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 687

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(100) NOT NULL UNIQUE` |
| `description` | `VARCHAR(250)` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `coupons`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1463

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `code` | `VARCHAR(50) UNIQUE NOT NULL` |
| `discount_id` | `UUID NOT NULL REFERENCES %I.pos_discounts(id) ON DELETE CASCADE` |
| `is_single_use` | `BOOLEAN DEFAULT TRUE` |
| `max_uses` | `INT` |
| `used_count` | `INT DEFAULT 0` |
| `expires_at` | `TIMESTAMP` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `created_by` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |

## `credit_note_applications`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3858

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `credit_note_id` | `INTEGER NOT NULL REFERENCES %I.credit_notes(id) ON DELETE RESTRICT` |
| `receivable_id` | `INTEGER REFERENCES %I.accounts_receivable(id) ON DELETE RESTRICT` |
| `amount` | `NUMERIC(12,2) NOT NULL CHECK (amount > 0)` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'reversed'))` |
| `idempotency_key` | `VARCHAR(100) NOT NULL` |
| `invoice_snapshot` | `JSONB` |
| `fiscal_snapshot` | `JSONB` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `reversed_at` | `TIMESTAMPTZ` |

## `credit_note_balances`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3882

| Columna | Declaraci?n |
|---|---|
| `customer_id` | `UUID NOT NULL` |
| `customer_ruc` | `VARCHAR(20)` |
| `balance` | `NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0)` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `credit_notes`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3814

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `invoice_id` | `UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL` |
| `reference_invoice` | `VARCHAR(50)` |
| `credit_note_number` | `VARCHAR(50)` |
| `reason` | `TEXT NOT NULL` |
| `items` | `JSONB DEFAULT '[]'` |
| `invoice_snapshot` | `JSONB` |
| `fiscal_snapshot` | `JSONB` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `subtotal` | `NUMERIC(10,2) DEFAULT 0` |
| `iva_amount` | `NUMERIC(10,2) DEFAULT 0` |
| `discount_amount` | `NUMERIC(10,2) DEFAULT 0` |
| `total` | `NUMERIC(10,2) DEFAULT 0` |
| `remaining_balance` | `NUMERIC(10,2) DEFAULT 0` |
| `customer_name` | `VARCHAR(255)` |
| `customer_ruc` | `VARCHAR(20)` |
| `customer_email` | `VARCHAR(255)` |
| `status` | `VARCHAR(20) DEFAULT 'emitida'` |
| `access_key` | `VARCHAR(60)` |
| `auth_number` | `VARCHAR(60)` |
| `auth_date` | `TIMESTAMP WITH TIME ZONE` |
| `signed_xml` | `TEXT` |
| `sri_message` | `TEXT` |
| `sri_json` | `JSONB` |
| `emission_date` | `TIMESTAMP WITH TIME ZONE DEFAULT NOW()` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `crm_custom_segments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3454

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(255) NOT NULL` |
| `description` | `TEXT` |
| `color` | `VARCHAR(20) DEFAULT '#6842fe'` |
| `conditions` | `JSONB DEFAULT '{}'::jsonb` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `crm_interactions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3436

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE` |
| `type` | `VARCHAR(50) NOT NULL` |
| `subject` | `VARCHAR(255)` |
| `description` | `TEXT` |
| `created_by` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `customers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 663

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `name` | `VARCHAR(255) NOT NULL` |
| `email` | `VARCHAR(255)` |
| `phone` | `VARCHAR(20)` |
| `document_type` | `VARCHAR(20) DEFAULT 'cedula'` |
| `document_number` | `VARCHAR(50) UNIQUE` |
| `address` | `TEXT` |
| `notes` | `TEXT` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `daily_order_counter`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1029

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `order_date` | `DATE NOT NULL UNIQUE` |
| `last_number` | `INTEGER NOT NULL DEFAULT 0` |
| `created_at` | `TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil')` |
| `updated_at` | `TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil')` |

## `debit_notes`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3925

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `invoice_id` | `UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL` |
| `reference_invoice` | `VARCHAR(50)` |
| `debit_note_number` | `VARCHAR(50)` |
| `reason` | `TEXT NOT NULL` |
| `additional_value` | `NUMERIC(12,2) DEFAULT 0` |
| `interest_value` | `NUMERIC(12,2) DEFAULT 0` |
| `subtotal` | `NUMERIC(12,2) DEFAULT 0` |
| `iva_amount` | `NUMERIC(12,2) DEFAULT 0` |
| `total` | `NUMERIC(12,2) DEFAULT 0` |
| `customer_name` | `VARCHAR(255)` |
| `customer_ruc` | `VARCHAR(20)` |
| `customer_email` | `VARCHAR(255)` |
| `status` | `VARCHAR(20) DEFAULT 'pendiente'` |
| `access_key` | `VARCHAR(60)` |
| `auth_number` | `VARCHAR(60)` |
| `signed_xml` | `TEXT` |
| `sri_message` | `TEXT` |
| `sri_json` | `JSONB` |
| `emission_date` | `TIMESTAMPTZ DEFAULT NOW()` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `delivery_orders`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3184

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `address` | `TEXT NOT NULL` |
| `driver_id` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `status` | `VARCHAR(20) DEFAULT 'generated'` |
| `estimated_at` | `TIMESTAMP` |
| `delivered_at` | `TIMESTAMP` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `delivery_routes`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3213

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `driver_id` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `date` | `DATE NOT NULL` |
| `start_point` | `TEXT` |
| `end_point` | `TEXT` |
| `status` | `VARCHAR(20) DEFAULT 'planned'` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `dining_tables`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3103

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `table_number` | `INT NOT NULL UNIQUE` |
| `seats` | `INT DEFAULT 4` |
| `location` | `VARCHAR(100)` |
| `status` | `VARCHAR(20) DEFAULT 'available'` |
| `current_order_id` | `UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `ecommerce_order_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3569

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.ecommerce_orders(id) ON DELETE CASCADE` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `product_name` | `VARCHAR(255) NOT NULL` |
| `quantity` | `INT NOT NULL DEFAULT 1` |
| `unit_price` | `NUMERIC(12,2) NOT NULL` |
| `line_total` | `NUMERIC(12,2) NOT NULL` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `ecommerce_orders`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3548

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_number` | `VARCHAR(50) NOT NULL UNIQUE` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `subtotal` | `NUMERIC(12,2) DEFAULT 0` |
| `tax_amount` | `NUMERIC(12,2) DEFAULT 0` |
| `total` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `shipping_address` | `TEXT` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `einvoice_config`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3718

| Columna | Declaraci?n |
|---|---|
| `id` | `INT PRIMARY KEY DEFAULT 1` |
| `ruc` | `VARCHAR(13)` |
| `razon_social` | `VARCHAR(300)` |
| `nombre_comercial` | `VARCHAR(300)` |
| `direccion_matriz` | `VARCHAR(300)` |
| `direccion_establecimiento` | `VARCHAR(300)` |
| `contribuyente_especial` | `VARCHAR(50)` |
| `obligado_contabilidad` | `BOOLEAN DEFAULT false` |
| `ambiente` | `VARCHAR(2) DEFAULT '1'` |
| `serie_estab` | `VARCHAR(3) DEFAULT '001'` |
| `serie_pto_emision` | `VARCHAR(3) DEFAULT '001'` |
| `secuencial_actual` | `INT DEFAULT 1` |
| `secuencial_credit_notes` | `INT DEFAULT 1` |
| `p12_path` | `TEXT` |
| `p12_password` | `TEXT` |
| `p12_base64` | `TEXT` |
| `cert_valid_until` | `DATE` |
| `has_signature` | `BOOLEAN DEFAULT false` |
| `logo_url` | `TEXT` |
| `updated_at` | `TIMESTAMP WITH TIME ZONE DEFAULT NOW()` |

## `einvoice_remissions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3967

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `invoice_id` | `UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL` |
| `number` | `VARCHAR(50)` |
| `emission_date` | `TIMESTAMPTZ` |
| `status` | `VARCHAR(20) DEFAULT 'pendiente'` |
| `data` | `JSONB DEFAULT '{}'::jsonb` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `einvoice_reports`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3977

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `report_type` | `VARCHAR(50)` |
| `generated_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `params` | `JSONB DEFAULT '{}'::jsonb` |
| `payload` | `JSONB` |

## `einvoice_retentions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3985

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `number` | `VARCHAR(50)` |
| `emission_date` | `TIMESTAMPTZ` |
| `supplier_name` | `VARCHAR(255)` |
| `supplier_ruc` | `VARCHAR(20)` |
| `invoice_ref` | `VARCHAR(50)` |
| `base_imponible` | `NUMERIC(12,2) DEFAULT 0` |
| `total_retenido` | `NUMERIC(12,2) DEFAULT 0` |
| `detalles` | `JSONB DEFAULT '[]'::jsonb` |
| `status` | `VARCHAR(20) DEFAULT 'pendiente'` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `einvoice_voids`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3954

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `invoice_id` | `UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL` |
| `invoice_number` | `VARCHAR(50) NOT NULL` |
| `customer_name` | `VARCHAR(255)` |
| `customer_ruc` | `VARCHAR(20)` |
| `reason` | `TEXT NOT NULL` |
| `total` | `NUMERIC(12,2) DEFAULT 0` |
| `void_date` | `DATE` |
| `status` | `VARCHAR(20) DEFAULT 'pendiente'` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `einvoices`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3750

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `invoice_number` | `VARCHAR(20)` |
| `access_key` | `VARCHAR(49)` |
| `auth_number` | `VARCHAR(49)` |
| `customer_id` | `UUID` |
| `customer_name` | `VARCHAR(300)` |
| `customer_ruc` | `VARCHAR(20)` |
| `customer_email` | `VARCHAR(200)` |
| `customer_phone` | `VARCHAR(20)` |
| `subtotal` | `NUMERIC(10,2) DEFAULT 0` |
| `iva_amount` | `NUMERIC(10,2) DEFAULT 0` |
| `total` | `NUMERIC(10,2) DEFAULT 0` |
| `discount_amount` | `NUMERIC(10,2) DEFAULT 0` |
| `items` | `JSONB` |
| `signed_xml` | `TEXT` |
| `status` | `VARCHAR(30) DEFAULT 'pendiente'` |
| `sri_message` | `TEXT` |
| `sri_json` | `JSONB` |
| `emission_date` | `TIMESTAMP WITH TIME ZONE DEFAULT NOW()` |
| `auth_date` | `TIMESTAMP WITH TIME ZONE` |
| `created_at` | `TIMESTAMP WITH TIME ZONE DEFAULT NOW()` |
| `updated_at` | `TIMESTAMP WITH TIME ZONE DEFAULT NOW()` |
| `credited_amount` | `NUMERIC(10, 2) DEFAULT 0` |

## `email_campaigns`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3469

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `title` | `VARCHAR(255) NOT NULL` |
| `subject` | `VARCHAR(500) NOT NULL` |
| `content` | `TEXT NOT NULL` |
| `image_url` | `TEXT` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `sent_at` | `TIMESTAMPTZ` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `email_logs`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3629

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `template_id` | `INTEGER` |
| `recipient` | `VARCHAR(500)` |
| `recipients` | `JSONB` |
| `subject` | `VARCHAR(500)` |
| `type` | `VARCHAR(20) DEFAULT 'single'` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `sent_at` | `TIMESTAMPTZ` |
| `error_message` | `TEXT` |
| `invoice_id` | `INTEGER` |
| `invoice_number` | `VARCHAR(100)` |
| `recipient_count` | `INTEGER` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `email_templates`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3610

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(255) NOT NULL` |
| `subject` | `VARCHAR(500) NOT NULL` |
| `body` | `TEXT NOT NULL` |
| `category` | `VARCHAR(50) DEFAULT 'general'` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `emission_points`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 620

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE` |
| `code` | `VARCHAR(3) NOT NULL` |
| `description` | `VARCHAR(150)` |
| `sri_environment` | `VARCHAR(2) NOT NULL DEFAULT '1'` |
| `is_default` | `BOOLEAN NOT NULL DEFAULT FALSE` |
| `active` | `BOOLEAN NOT NULL DEFAULT TRUE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `employee_branch_assignments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 789

| Columna | Declaraci?n |
|---|---|
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `employee_leaves`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3364

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `leave_type` | `VARCHAR(30) NOT NULL` |
| `start_date` | `DATE NOT NULL` |
| `end_date` | `DATE NOT NULL` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `employee_payroll_details`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3410

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `payroll_id` | `UUID NOT NULL REFERENCES %I.employee_payrolls(id) ON DELETE CASCADE` |
| `concept` | `VARCHAR(100) NOT NULL` |
| `type` | `VARCHAR(20) NOT NULL` |
| `amount` | `NUMERIC(12,2) NOT NULL` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `employee_payrolls`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3383

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `period_start` | `DATE NOT NULL` |
| `period_end` | `DATE NOT NULL` |
| `payment_date` | `DATE` |
| `base_salary` | `NUMERIC(12,2) DEFAULT 0` |
| `total_hours` | `NUMERIC(10,2) DEFAULT 0` |
| `extra_hours` | `NUMERIC(10,2) DEFAULT 0` |
| `bonuses` | `NUMERIC(12,2) DEFAULT 0` |
| `deductions` | `NUMERIC(12,2) DEFAULT 0` |
| `gross_salary` | `NUMERIC(12,2) DEFAULT 0` |
| `net_salary` | `NUMERIC(12,2) DEFAULT 0` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `payment_type` | `VARCHAR(20) DEFAULT 'hourly'` |

## `employee_schedules`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3341

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `schedule_date` | `DATE NOT NULL` |
| `shift_start` | `TIME NOT NULL` |
| `shift_end` | `TIME NOT NULL` |
| `type` | `VARCHAR(30)` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `employees`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 772

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `full_name` | `VARCHAR(255) NOT NULL` |
| `email` | `VARCHAR(255)` |
| `phone` | `VARCHAR(20)` |
| `position` | `VARCHAR(100)` |
| `department` | `VARCHAR(100)` |
| `document_number` | `VARCHAR(50)` |
| `salary` | `NUMERIC(12,2)` |
| `payment_type` | `VARCHAR(20) DEFAULT 'hourly'` |
| `hired_at` | `DATE` |
| `status` | `VARCHAR(20) DEFAULT 'active'` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `expense_categories`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2954

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(100) NOT NULL UNIQUE` |
| `color` | `VARCHAR(7) DEFAULT '#95a5a6'` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `expenses`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2969

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `reference` | `VARCHAR(100)` |
| `description` | `VARCHAR(500)` |
| `amount` | `NUMERIC(10,2) NOT NULL DEFAULT 0` |
| `date` | `DATE NOT NULL DEFAULT CURRENT_DATE` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `category_id` | `INTEGER REFERENCES %I.expense_categories(id) ON DELETE SET NULL` |
| `supplier` | `VARCHAR(255)` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `fifo_lots`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2873

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `purchase_receipt_id` | `UUID` |
| `purchase_order_item_comm_id` | `UUID` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `transfer_id` | `UUID` |
| `transfer_item_id` | `BIGINT` |
| `production_batch_id` | `UUID` |
| `source_fifo_lot_id` | `UUID REFERENCES %I.fifo_lots(id) ON DELETE SET NULL` |
| `quantity` | `NUMERIC(14,3) NOT NULL CHECK (quantity > 0)` |
| `remaining_quantity` | `NUMERIC(14,3) NOT NULL CHECK (remaining_quantity >= 0)` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL` |
| `purchase_date` | `DATE NOT NULL` |
| `is_active` | `BOOLEAN DEFAULT TRUE` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP %s` |

## `income_categories`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2996

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(100) NOT NULL UNIQUE` |
| `color` | `VARCHAR(7) DEFAULT '#27ae60'` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `incomes`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3009

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `date` | `DATE NOT NULL DEFAULT CURRENT_DATE` |
| `category_id` | `INTEGER REFERENCES %I.income_categories(id) ON DELETE SET NULL` |
| `description` | `VARCHAR(500)` |
| `amount` | `NUMERIC(10,2) NOT NULL DEFAULT 0` |
| `reference` | `VARCHAR(100)` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `incomes_extras`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1678

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `date` | `DATE NOT NULL` |
| `amount` | `NUMERIC(10,2) NOT NULL` |
| `payment_method` | `VARCHAR(20) NOT NULL DEFAULT 'cash'` |
| `description` | `TEXT` |
| `user_id` | `VARCHAR(100)` |
| `user_name` | `VARCHAR(200)` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `inventory_movements`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1833, 2165

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `type` | `VARCHAR(20) NOT NULL` |
| `quantity` | `NUMERIC(14,3) NOT NULL` |
| `unit_cost` | `NUMERIC(12,2)` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `applied` | `BOOLEAN DEFAULT false` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `reference_id` | `TEXT` |
| `reference_type` | `TEXT` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `type` | `VARCHAR(20) NOT NULL` |
| `quantity` | `NUMERIC(14,3) NOT NULL` |
| `unit_cost` | `NUMERIC(12,2)` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `applied` | `BOOLEAN DEFAULT FALSE` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `reference_id` | `TEXT` |
| `reference_type` | `TEXT` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |

## `inventory_physical`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1732

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(150)` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'open'` |
| `started_date` | `DATE NOT NULL DEFAULT CURRENT_DATE` |
| `started_time` | `TIME NOT NULL DEFAULT CURRENT_TIME` |
| `closed_date` | `DATE` |
| `closed_time` | `TIME` |
| `total_items` | `INT DEFAULT 0` |
| `counted_items` | `INT DEFAULT 0` |
| `pending_items` | `INT DEFAULT 0` |
| `notes` | `TEXT` |
| `created_by_global` | `UUID REFERENCES public.users(id) ON DELETE SET NULL` |
| `created_by_tenant` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `closed_by_global` | `UUID REFERENCES public.users(id) ON DELETE SET NULL` |
| `closed_by_tenant` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `inventory_physical_categories`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1796

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `inventory_id` | `INT NOT NULL REFERENCES %I.inventory_physical(id) ON DELETE CASCADE` |
| `category_id` | `INT NOT NULL REFERENCES %I.categories(id) ON DELETE CASCADE` |

## `inventory_physical_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1810

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `inventory_id` | `INT NOT NULL REFERENCES %I.inventory_physical(id) ON DELETE CASCADE` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `product_name` | `VARCHAR(255) NOT NULL` |
| `system_stock` | `NUMERIC(14,3) NOT NULL` |
| `counted_stock` | `NUMERIC(14,3)` |
| `difference` | `NUMERIC(14,3)` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'pending'` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `kitchen_tasks`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3127

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'pending'` |
| `priority` | `INT DEFAULT 0` |
| `started_at` | `TIMESTAMP` |
| `finished_at` | `TIMESTAMP` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `loyalty_points`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3496

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE` |
| `points` | `INT NOT NULL DEFAULT 0` |
| `type` | `VARCHAR(20) NOT NULL` |
| `reference_id` | `UUID` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `notifications`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3592

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID REFERENCES %I.users(id) ON DELETE CASCADE` |
| `type` | `VARCHAR(50) NOT NULL` |
| `title` | `VARCHAR(255)` |
| `content` | `TEXT` |
| `is_read` | `BOOLEAN DEFAULT false` |
| `sent_at` | `TIMESTAMPTZ` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `order_collaborators`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1695

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `collaborator_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE RESTRICT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `pos_discounts`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1090

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `name` | `VARCHAR(100) NOT NULL` |
| `description` | `TEXT` |
| `type` | `VARCHAR(20) NOT NULL CHECK (type IN ('percentage', 'fixed', 'buy_x_get_y', 'bulk', 'coupon'))` |
| `value` | `NUMERIC(10,2) NOT NULL` |
| `applies_to` | `VARCHAR(20) DEFAULT 'order' CHECK (applies_to IN ('order', 'product', 'category', 'products_list'))` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE SET NULL` |
| `reward_product_id` | `UUID REFERENCES %I.products(id) ON DELETE SET NULL` |
| `category_id` | `INT REFERENCES %I.categories(id) ON DELETE SET NULL` |
| `min_amount` | `NUMERIC(12,2) DEFAULT 0` |
| `max_discount` | `NUMERIC(12,2)` |
| `min_quantity` | `INT DEFAULT 1` |
| `free_quantity` | `INT NOT NULL DEFAULT 1` |
| `code` | `VARCHAR(50) UNIQUE` |
| `usage_limit` | `INT` |
| `used_count` | `INT DEFAULT 0` |
| `per_user_limit` | `INT` |
| `days_of_week` | `INT[]` |
| `start_time` | `TIME` |
| `end_time` | `TIME` |
| `start_date` | `TIMESTAMP` |
| `end_date` | `TIMESTAMP` |
| `stackable` | `BOOLEAN DEFAULT FALSE` |
| `priority` | `INT DEFAULT 0` |
| `customer_segment` | `VARCHAR(20) DEFAULT 'all' CHECK (customer_segment IN ('all', 'new', 'frequent', 'vip'))` |
| `is_active` | `BOOLEAN DEFAULT TRUE` |
| `created_by` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `pos_order_discounts`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1439

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `discount_id` | `UUID REFERENCES %I.pos_discounts(id) ON DELETE SET NULL` |
| `discount_name` | `VARCHAR(100)` |
| `discount_type` | `VARCHAR(20)` |
| `discount_value` | `NUMERIC(10,2)` |
| `amount` | `NUMERIC(12,2) NOT NULL` |
| `original_subtotal` | `NUMERIC(12,2)` |
| `final_subtotal` | `NUMERIC(12,2)` |
| `coupon_code` | `VARCHAR(50)` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `pos_order_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1309

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `product_name` | `VARCHAR(255) NOT NULL DEFAULT ''` |
| `code` | `VARCHAR(50)` |
| `quantity` | `INT NOT NULL DEFAULT 1` |
| `unit_price` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `tax_rate` | `NUMERIC(10,2) NOT NULL DEFAULT 0` |
| `iva_amount` | `NUMERIC(10,2) NOT NULL DEFAULT 0` |
| `line_total` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `notes` | `TEXT` |
| `paid` | `BOOLEAN DEFAULT FALSE` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `pos_orders`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1138

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_number` | `VARCHAR(20) NOT NULL` |
| `order_type` | `VARCHAR(20) NOT NULL DEFAULT 'dine_in'` |
| `status` | `%I.order_status NOT NULL DEFAULT 'pending'` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `customer_name` | `VARCHAR(255)` |
| `customer_document_number` | `VARCHAR(20)` |
| `customer_email` | `VARCHAR(255)` |
| `collaborator_id` | `UUID REFERENCES %I.employees(id) ON DELETE SET NULL` |
| `mesa_numero` | `INT` |
| `subtotal` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `tax_rate` | `NUMERIC(5,2) NOT NULL DEFAULT 15` |
| `tax_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `total` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `discount_id` | `UUID REFERENCES %I.pos_discounts(id) ON DELETE SET NULL` |
| `discount_amount` | `NUMERIC(12,2) DEFAULT 0` |
| `notes` | `TEXT` |
| `created_by` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `session_id` | `UUID` |
| `journey_id` | `UUID` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `printed_at` | `TIMESTAMP` |
| `printed` | `BOOLEAN NOT NULL DEFAULT FALSE` |
| `print_status` | `VARCHAR(20) NOT NULL DEFAULT 'pending' CONSTRAINT pos_orders_print_status_check CHECK (print_status IN ( 'pending', 'claimed', 'printing', 'printed', 'failed', 'retry_pending', 'ambiguous' ))` |
| `print_consumer_id` | `UUID` |
| `print_claim_token` | `UUID` |
| `print_claimed_at` | `TIMESTAMPTZ` |
| `print_claim_expires_at` | `TIMESTAMPTZ` |
| `print_printing_at` | `TIMESTAMPTZ` |
| `print_failed_at` | `TIMESTAMPTZ` |
| `print_retry_count` | `INTEGER NOT NULL DEFAULT 0 CONSTRAINT pos_orders_print_retry_count_check CHECK (print_retry_count >= 0)` |
| `print_last_error` | `TEXT` |
| `print_attempt_id` | `UUID` |
| `inventory_processed_at` | `TIMESTAMPTZ` |

## `pos_payments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1335

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE RESTRICT` |
| `payment_method` | `VARCHAR(50) NOT NULL DEFAULT 'cash'` |
| `amount` | `NUMERIC(12,2) NOT NULL` |
| `reference_number` | `VARCHAR(100)` |
| `session_id` | `UUID` |
| `status` | `%I.payment_status NOT NULL DEFAULT 'pending'` |
| `paid_at` | `TIMESTAMP` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `print_attempts`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1233

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `consumer_id` | `UUID NOT NULL REFERENCES %I.print_consumers(id) ON DELETE RESTRICT` |
| `claim_token` | `UUID NOT NULL` |
| `state` | `VARCHAR(20) NOT NULL` |
| `attempt_number` | `INTEGER NOT NULL DEFAULT 1` |
| `claimed_at` | `TIMESTAMPTZ` |
| `printing_started_at` | `TIMESTAMPTZ` |
| `confirmed_at` | `TIMESTAMPTZ` |
| `failed_at` | `TIMESTAMPTZ` |
| `expires_at` | `TIMESTAMPTZ` |
| `error_message` | `TEXT` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `print_consumers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1218

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `user_id` | `UUID NOT NULL` |
| `name` | `VARCHAR(120) NOT NULL` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `emission_point_ids` | `INTEGER[] NOT NULL DEFAULT '{}'` |
| `active` | `BOOLEAN NOT NULL DEFAULT TRUE` |
| `revoked_at` | `TIMESTAMPTZ` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `print_resolutions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1256

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `original_attempt_id` | `UUID NOT NULL REFERENCES %I.print_attempts(id) ON DELETE RESTRICT` |
| `resolved_by_user_id` | `UUID NOT NULL` |
| `decision` | `VARCHAR(20) NOT NULL` |
| `reason` | `TEXT NOT NULL` |
| `new_attempt_id` | `UUID REFERENCES %I.print_attempts(id) ON DELETE RESTRICT` |
| `resolved_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `product_stock`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1869, 2194

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL DEFAULT 0` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL DEFAULT 0` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `product_supplier_history`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2844

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `product_id` | `UUID NOT NULL` |
| `supplier_id` | `UUID NOT NULL` |
| `last_unit_cost` | `NUMERIC(12,2)` |
| `last_order_date` | `TIMESTAMP` |
| `total_orders` | `INTEGER DEFAULT 0` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `production_batch_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2129

| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `production_batch_id` | `UUID NOT NULL REFERENCES %I.production_batches(id) ON DELETE CASCADE` |
| `raw_material_id` | `UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT` |
| `source_recipe_id` | `UUID REFERENCES %I.recipes(id) ON DELETE SET NULL` |
| `quantity` | `NUMERIC(14,3) NOT NULL CHECK (quantity > 0)` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0)` |
| `total_cost` | `NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0)` |

## `production_batches`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2115

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY` |
| `batch_number` | `VARCHAR(50) NOT NULL UNIQUE` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `recipe_id` | `UUID NOT NULL REFERENCES %I.recipes(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL CHECK (quantity > 0)` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0)` |
| `total_cost` | `NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0)` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (status = 'completed')` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `products`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 703

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `code` | `VARCHAR(50) NOT NULL UNIQUE` |
| `name` | `VARCHAR(255) NOT NULL` |
| `description` | `TEXT` |
| `category_id` | `INT REFERENCES %I.categories(id) ON DELETE SET NULL` |
| `unit_cost` | `NUMERIC(12,2) DEFAULT 0` |
| `selling_price` | `NUMERIC(12,2) NOT NULL` |
| `tax_rate` | `NUMERIC(5,2) DEFAULT 0` |
| `is_taxable` | `NUMERIC(5,2) DEFAULT 0 NOT NULL` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `sku` | `VARCHAR(100)` |
| `barcode` | `VARCHAR(100)` |
| `stock` | `NUMERIC(14,3) DEFAULT 0` |
| `min_stock` | `INT DEFAULT 0` |
| `product_type` | `VARCHAR(20) DEFAULT 'COMMERCIAL' NOT NULL` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_order_item_suppliers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2559

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `purchase_order_item_id` | `UUID` |
| `supplier_id` | `UUID NOT NULL` |
| `item_comm_id` | `UUID` |
| `item_man_id` | `UUID` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `unit_cost` | `NUMERIC(12,2) NOT NULL` |
| `line_total` | `NUMERIC(12,2) NOT NULL` |
| `received_qty` | `NUMERIC(12,3) DEFAULT 0` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_order_items_comm`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2471

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID DEFAULT gen_random_uuid()` |
| `purchase_order_id` | `UUID NOT NULL` |
| `product_id` | `UUID NOT NULL` |
| `quantity` | `INTEGER NOT NULL DEFAULT 1` |
| `received_qty` | `INTEGER DEFAULT 0` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_order_items_man`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2508

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID DEFAULT gen_random_uuid()` |
| `purchase_order_id` | `UUID NOT NULL` |
| `product_id` | `UUID NOT NULL` |
| `recipe_id` | `UUID NOT NULL` |
| `raw_material_id` | `UUID NOT NULL` |
| `quantity` | `NUMERIC(12, 3) NOT NULL DEFAULT 0` |
| `required_quantity` | `NUMERIC(12, 3) NOT NULL DEFAULT 0` |
| `received_qty` | `NUMERIC(12, 3) DEFAULT 0` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_orders`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2440

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `order_number` | `VARCHAR(50) UNIQUE NOT NULL` |
| `order_type` | `VARCHAR(20) NOT NULL DEFAULT 'COMMERCIAL'` |
| `status` | `VARCHAR(20) DEFAULT 'draft'` |
| `order_date` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `expected_at` | `TIMESTAMP` |
| `received_at` | `TIMESTAMP` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_receipt_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2672

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `receipt_id` | `UUID NOT NULL` |
| `purchase_order_item_comm_id` | `UUID` |
| `purchase_order_item_man_id` | `UUID` |
| `purchase_order_item_supplier_id` | `UUID` |
| `product_id` | `UUID NOT NULL` |
| `product_name` | `VARCHAR(255) NOT NULL` |
| `quantity` | `NUMERIC(12, 3) NOT NULL` |
| `unit_cost` | `NUMERIC(12, 2) NOT NULL` |
| `line_total` | `NUMERIC(12, 2) NOT NULL` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_receipt_items_comm`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2739

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `receipt_id` | `UUID NOT NULL` |
| `purchase_order_item_comm_id` | `UUID NOT NULL` |
| `product_id` | `UUID NOT NULL` |
| `product_name` | `VARCHAR(255) NOT NULL` |
| `quantity` | `INTEGER NOT NULL` |
| `unit_cost` | `NUMERIC(12,2) NOT NULL` |
| `line_total` | `NUMERIC(12,2) NOT NULL` |
| `purchase_order_item_supplier_id` | `UUID` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_receipt_items_man`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2777

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `receipt_id` | `UUID NOT NULL` |
| `purchase_order_item_man_id` | `UUID NOT NULL` |
| `raw_material_id` | `UUID NOT NULL` |
| `raw_material_name` | `VARCHAR(255) NOT NULL` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `unit_cost` | `NUMERIC(12,2) NOT NULL` |
| `line_total` | `NUMERIC(12,2) NOT NULL` |
| `purchase_order_item_supplier_id` | `UUID` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `purchase_receipt_requests`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2655

| Columna | Declaraci?n |
|---|---|
| `request_key` | `VARCHAR(100) PRIMARY KEY` |
| `purchase_order_id` | `UUID NOT NULL REFERENCES %I.purchase_orders(id) ON DELETE RESTRICT` |
| `payload_hash` | `VARCHAR(64) NOT NULL` |
| `response` | `JSONB` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `completed_at` | `TIMESTAMPTZ` |

## `purchase_receipts`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2601

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `receipt_number` | `VARCHAR(50) UNIQUE NOT NULL` |
| `purchase_order_id` | `UUID NOT NULL` |
| `supplier_id` | `UUID NOT NULL` |
| `receipt_date` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `status` | `VARCHAR(20) DEFAULT 'draft'` |
| `total` | `NUMERIC(12,2) DEFAULT 0` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `payment_method` | `VARCHAR(50)` |
| `payment_reference` | `VARCHAR(100)` |
| `paid_at` | `TIMESTAMP` |
| `destination_warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |

## `push_notifications_history`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3670

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `title` | `VARCHAR(255) NOT NULL` |
| `body` | `TEXT` |
| `icon` | `VARCHAR(500)` |
| `url` | `VARCHAR(500)` |
| `sent_count` | `INTEGER DEFAULT 0` |
| `failed_count` | `INTEGER DEFAULT 0` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `push_subscriptions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3653

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `endpoint` | `TEXT NOT NULL UNIQUE` |
| `p256dh` | `VARCHAR(500) NOT NULL` |
| `auth` | `VARCHAR(500) NOT NULL` |
| `user_agent` | `TEXT` |
| `user_id` | `UUID` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `raw_material_movements`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1983, 2278

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `raw_material_id` | `UUID NOT NULL` |
| `movement_type` | `VARCHAR(20) NOT NULL` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `previous_stock` | `NUMERIC(12,3)` |
| `current_stock` | `NUMERIC(12,3)` |
| `reference_type` | `VARCHAR(30)` |
| `reference_id` | `UUID` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `unit_cost` | `NUMERIC(14,4)` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `raw_material_id` | `UUID NOT NULL` |
| `movement_type` | `VARCHAR(20) NOT NULL` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `previous_stock` | `NUMERIC(12,3)` |
| `current_stock` | `NUMERIC(12,3)` |
| `reference_type` | `VARCHAR(30)` |
| `reference_id` | `UUID` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `unit_cost` | `NUMERIC(14,4)` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `raw_material_stock`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 2019, 2298

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `raw_material_id` | `UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0)` |
| `average_unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0)` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `raw_material_id` | `UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0)` |
| `average_unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0)` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `raw_material_supplier_history`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2816

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `raw_material_id` | `UUID NOT NULL` |
| `supplier_id` | `UUID NOT NULL` |
| `last_unit_cost` | `NUMERIC(12,2)` |
| `last_order_date` | `TIMESTAMP` |
| `total_orders` | `INTEGER DEFAULT 0` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `raw_materials`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1929, 2237

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `code` | `VARCHAR(50) NOT NULL UNIQUE` |
| `name` | `VARCHAR(255) NOT NULL` |
| `description` | `TEXT` |
| `unit` | `VARCHAR(30) NOT NULL` |
| `stock` | `NUMERIC(14,3) NOT NULL DEFAULT 0` |
| `min_stock` | `NUMERIC(12,3) NOT NULL DEFAULT 0` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0` |
| `barcode` | `VARCHAR(100)` |
| `sku` | `VARCHAR(100)` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `is_composite` | `BOOLEAN DEFAULT false` |
| `recipe_id` | `UUID` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `code` | `VARCHAR(50) NOT NULL UNIQUE` |
| `name` | `VARCHAR(255) NOT NULL` |
| `description` | `TEXT` |
| `unit` | `VARCHAR(30) NOT NULL` |
| `stock` | `NUMERIC(14,3) NOT NULL DEFAULT 0` |
| `min_stock` | `NUMERIC(12,3) NOT NULL DEFAULT 0` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0` |
| `barcode` | `VARCHAR(100)` |
| `sku` | `VARCHAR(100)` |
| `is_active` | `BOOLEAN DEFAULT TRUE` |
| `is_composite` | `BOOLEAN DEFAULT FALSE` |
| `recipe_id` | `UUID` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `receivable_payments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2379

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `receivable_id` | `INTEGER NOT NULL REFERENCES %I.accounts_receivable(id) ON DELETE CASCADE` |
| `amount` | `NUMERIC(12,2) NOT NULL CHECK (amount > 0)` |
| `payment_method` | `VARCHAR(50) NOT NULL DEFAULT 'efectivo'` |
| `reference_number` | `VARCHAR(100)` |
| `user_id` | `UUID` |
| `notes` | `TEXT` |
| `session_id` | `UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL` |
| `paid_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `recipe_ingredients`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1960, 2257

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `recipe_id` | `UUID NOT NULL` |
| `raw_material_id` | `UUID NOT NULL` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `unit` | `VARCHAR(30)` |
| `unit_cost` | `NUMERIC(14,4)` |
| `total_cost` | `NUMERIC(14,4)` |
| `conversion_factor` | `NUMERIC(12,3) DEFAULT 1` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `recipe_id` | `UUID NOT NULL` |
| `raw_material_id` | `UUID NOT NULL` |
| `quantity` | `NUMERIC(12,3) NOT NULL` |
| `unit` | `VARCHAR(30)` |
| `unit_cost` | `NUMERIC(14,4)` |
| `total_cost` | `NUMERIC(14,4)` |
| `conversion_factor` | `NUMERIC(12,3) DEFAULT 1` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `recipes`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 1909, 2223

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `product_id` | `UUID NOT NULL UNIQUE` |
| `description` | `TEXT` |
| `yield_qty` | `NUMERIC(12,3) DEFAULT 1` |
| `yield_unit` | `VARCHAR(50) DEFAULT 'unidad'` |
| `total_cost` | `NUMERIC(14,4) DEFAULT 0` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `product_id` | `UUID NOT NULL UNIQUE` |
| `description` | `TEXT` |
| `yield_qty` | `NUMERIC(12,3) DEFAULT 1` |
| `yield_unit` | `VARCHAR(50) DEFAULT 'unidad'` |
| `total_cost` | `NUMERIC(14,4) DEFAULT 0` |
| `is_active` | `BOOLEAN DEFAULT TRUE` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `refund_requests`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3894

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `credit_note_id` | `INTEGER REFERENCES %I.credit_notes(id) ON DELETE RESTRICT` |
| `receivable_id` | `INTEGER REFERENCES %I.accounts_receivable(id) ON DELETE RESTRICT` |
| `amount` | `NUMERIC(12,2) NOT NULL CHECK (amount > 0)` |
| `origin` | `TEXT` |
| `method` | `VARCHAR(50)` |
| `evidence` | `JSONB` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'solicitado' CHECK (status IN ('solicitado', 'aprobado', 'procesando', 'confirmado', 'fallido'))` |
| `requested_by` | `UUID` |
| `approved_by` | `UUID` |
| `executed_by` | `UUID` |
| `idempotency_key` | `VARCHAR(100) NOT NULL` |
| `external_reference` | `VARCHAR(200)` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `processed_at` | `TIMESTAMPTZ` |
| `confirmed_at` | `TIMESTAMPTZ` |
| `failed_at` | `TIMESTAMPTZ` |
| `failure_reason` | `TEXT` |

## `reports_cache`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 4091

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `report_type` | `VARCHAR(100) NOT NULL` |
| `params` | `JSONB` |
| `payload` | `JSONB` |
| `generated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `expires_at` | `TIMESTAMP` |

## `reservations`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3151

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `customer_name` | `VARCHAR(255)` |
| `party_size` | `INT NOT NULL DEFAULT 1` |
| `reservation_time` | `TIMESTAMP NOT NULL` |
| `table_id` | `UUID` |
| `status` | `VARCHAR(20) DEFAULT 'scheduled'` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `retail_session_orders`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 4067

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `session_id` | `UUID NOT NULL REFERENCES %I.retail_sessions(id) ON DELETE CASCADE` |
| `order_id` | `UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `retail_sessions`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 4034

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `cashier_id` | `UUID REFERENCES %I.users(id) ON DELETE SET NULL` |
| `cashier_name` | `VARCHAR(255)` |
| `opening_amount` | `NUMERIC(14,2) NOT NULL DEFAULT 0` |
| `closing_amount` | `NUMERIC(14,2)` |
| `cash_sales` | `NUMERIC(14,2) DEFAULT 0` |
| `card_sales` | `NUMERIC(14,2) DEFAULT 0` |
| `transfer_sales` | `NUMERIC(14,2) DEFAULT 0` |
| `total_sales` | `NUMERIC(14,2) DEFAULT 0` |
| `orders_count` | `INT DEFAULT 0` |
| `items_sold` | `INT DEFAULT 0` |
| `discounts_total` | `NUMERIC(14,2) DEFAULT 0` |
| `status` | `VARCHAR(20) DEFAULT 'open'` |
| `opened_at` | `TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP` |
| `closed_at` | `TIMESTAMP` |
| `notes` | `TEXT` |

## `retail_settings`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 4012

| Columna | Declaraci?n |
|---|---|
| `id` | `INT PRIMARY KEY DEFAULT 1` |
| `barcode_scan_enabled` | `BOOLEAN DEFAULT true` |
| `show_stock_in_pos` | `BOOLEAN DEFAULT true` |
| `require_customer_on_sale` | `BOOLEAN DEFAULT false` |
| `auto_open_cash_drawer` | `BOOLEAN DEFAULT true` |
| `default_payment_method` | `VARCHAR(50) DEFAULT 'cash'` |
| `price_display_mode` | `VARCHAR(20) DEFAULT 'with_tax'` |
| `low_stock_threshold` | `INT DEFAULT 5` |
| `allow_negative_stock` | `BOOLEAN DEFAULT false` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `roles`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 389

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(50) NOT NULL UNIQUE` |
| `description` | `TEXT` |
| `permissions` | `JSONB DEFAULT '[]'::jsonb` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `scheduled_notifications`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3689

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `title` | `VARCHAR(255) NOT NULL` |
| `message` | `TEXT NOT NULL` |
| `type` | `VARCHAR(50) NOT NULL` |
| `schedule_at` | `TIMESTAMPTZ NOT NULL` |
| `sent_at` | `TIMESTAMPTZ` |
| `status` | `VARCHAR(20) DEFAULT 'pending'` |
| `error` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `schema_migrations`
Declaraciones: 2; ubicaci?n aproximada de bloque(s) SQL: 4343, 64

Variante 1:
| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `version` | `VARCHAR(50) NOT NULL UNIQUE` |
| `module` | `VARCHAR(100) NOT NULL` |
| `description` | `TEXT` |
| `applied_at` | `TIMESTAMPTZ DEFAULT NOW()` |

Variante 2:
| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `version` | `VARCHAR(50) NOT NULL UNIQUE` |
| `module` | `VARCHAR(100) NOT NULL` |
| `description` | `TEXT` |
| `applied_at` | `TIMESTAMPTZ DEFAULT NOW()` |

## `service_queue`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3521

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `queue_type` | `VARCHAR(50) NOT NULL DEFAULT 'general'` |
| `ticket_num` | `INT NOT NULL` |
| `customer_id` | `UUID REFERENCES %I.customers(id) ON DELETE SET NULL` |
| `status` | `VARCHAR(20) DEFAULT 'waiting'` |
| `called_at` | `TIMESTAMP` |
| `served_at` | `TIMESTAMP` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `services`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3260

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `name` | `VARCHAR(255) NOT NULL` |
| `description` | `TEXT` |
| `price` | `NUMERIC(12,2) NOT NULL` |
| `duration_minutes` | `INT DEFAULT 30` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `settings`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 418

| Columna | Declaraci?n |
|---|---|
| `key` | `VARCHAR(100) PRIMARY KEY` |
| `value` | `TEXT` |
| `data_type` | `VARCHAR(50)` |
| `description` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `sri_sequences`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 635

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `emission_point_id` | `INTEGER NOT NULL REFERENCES %I.emission_points(id) ON DELETE CASCADE` |
| `document_type` | `VARCHAR(2) NOT NULL` |
| `current_sequence` | `INTEGER NOT NULL DEFAULT 0` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `stock_transfer_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2072

| Columna | Declaraci?n |
|---|---|
| `id` | `BIGSERIAL PRIMARY KEY` |
| `transfer_id` | `UUID NOT NULL REFERENCES %I.stock_transfers(id) ON DELETE RESTRICT` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `raw_material_id` | `UUID REFERENCES %I.raw_materials(id) ON DELETE RESTRICT` |
| `quantity` | `NUMERIC(14,3) NOT NULL CHECK (quantity > 0)` |
| `unit_cost` | `NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0)` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `stock_transfers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2047

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY` |
| `transfer_number` | `VARCHAR(80) NOT NULL UNIQUE` |
| `from_branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `to_branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `from_warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `to_warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'in_transit', 'completed', 'cancelled'))` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `completed_at` | `TIMESTAMPTZ` |

## `suppliers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 2415

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `name` | `VARCHAR(255) NOT NULL` |
| `tax_id` | `VARCHAR(50)` |
| `contact` | `VARCHAR(255)` |
| `phone` | `VARCHAR(20)` |
| `email` | `VARCHAR(255)` |
| `address` | `TEXT` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `tenant_provisioning_manifest`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 4361

| Columna | Declaraci?n |
|---|---|
| `singleton` | `BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton)` |
| `provisioner_version` | `INTEGER NOT NULL` |
| `modules` | `TEXT[] NOT NULL` |
| `schema_signature` | `TEXT NOT NULL` |
| `tables_created` | `INTEGER NOT NULL` |
| `provisioned_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `tracking_gps`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3236

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `driver_id` | `UUID REFERENCES %I.users(id) ON DELETE CASCADE` |
| `latitude` | `NUMERIC(10,7) NOT NULL` |
| `longitude` | `NUMERIC(10,7) NOT NULL` |
| `speed_kmh` | `NUMERIC(6,2)` |
| `tracked_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `user_branch_assignments`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 647

| Columna | Declaraci?n |
|---|---|
| `user_id` | `UUID NOT NULL REFERENCES %I.users(id) ON DELETE CASCADE` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `users`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 401

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `email` | `VARCHAR(255) NOT NULL UNIQUE` |
| `password_hash` | `VARCHAR(255) NOT NULL` |
| `first_name` | `VARCHAR(100)` |
| `last_name` | `VARCHAR(100)` |
| `role_id` | `INT REFERENCES %I.roles(id) ON DELETE RESTRICT` |
| `is_active` | `BOOLEAN DEFAULT true` |
| `last_login_at` | `TIMESTAMP` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |

## `warehouses`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 468

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `code` | `VARCHAR(20) NOT NULL` |
| `name` | `VARCHAR(150) NOT NULL` |
| `type` | `VARCHAR(20) NOT NULL` |
| `branch_id` | `INTEGER` |
| `description` | `TEXT` |
| `active` | `BOOLEAN NOT NULL DEFAULT TRUE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_container_movements`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1384

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `sale_id` | `UUID REFERENCES %I.water_pos_sales(id) ON DELETE SET NULL` |
| `order_id` | `UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL` |
| `route_id` | `UUID REFERENCES %I.water_distribution_routes(id) ON DELETE SET NULL` |
| `delivery_id` | `UUID REFERENCES %I.water_distribution_route_deliveries(id) ON DELETE SET NULL` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE` |
| `container_id` | `INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT` |
| `movement_type` | `VARCHAR(30) NOT NULL CHECK (movement_type IN ( 'refill', 'new', 'return', 'dispatch', 'sold', 'lost', 'broken', 'decommissioned', 'stock_in' ))` |
| `quantity` | `INTEGER NOT NULL CHECK (quantity > 0)` |
| `guarantee_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `created_by` | `UUID` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `reason` | `VARCHAR(100)` |
| `observation` | `TEXT` |
| `unit_price` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `total_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_containers`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 815

| Columna | Declaraci?n |
|---|---|
| `id` | `SERIAL PRIMARY KEY` |
| `name` | `VARCHAR(150) NOT NULL` |
| `sku` | `VARCHAR(100) NOT NULL UNIQUE` |
| `guarantee_price` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE SET NULL` |
| `active` | `BOOLEAN NOT NULL DEFAULT TRUE` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_customer_balances`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 847

| Columna | Declaraci?n |
|---|---|
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE` |
| `container_id` | `INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT` |
| `quantity` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0)` |
| `guarantee_balance` | `NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (guarantee_balance >= 0)` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_distribution_delivery_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 908

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `delivery_id` | `UUID NOT NULL REFERENCES %I.water_distribution_route_deliveries(id) ON DELETE CASCADE` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `product_name` | `VARCHAR(255)` |
| `product_code` | `VARCHAR(50)` |
| `container_id` | `INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT` |
| `container_name` | `VARCHAR(150) NOT NULL` |
| `liquid_return_warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE SET NULL` |
| `liquid_quantity` | `INTEGER NOT NULL DEFAULT 0 CHECK (liquid_quantity >= 0)` |
| `liquid_quantity_returned` | `INTEGER NOT NULL DEFAULT 0` |
| `container_issued` | `INTEGER NOT NULL DEFAULT 0 CHECK (container_issued >= 0)` |
| `container_returned` | `INTEGER NOT NULL DEFAULT 0 CHECK (container_returned >= 0)` |
| `unit_price` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `tax_rate` | `NUMERIC(5,2) NOT NULL DEFAULT 0` |
| `unit_tax_amount` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `line_total` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_distribution_route_deliveries`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 895

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `route_id` | `UUID NOT NULL REFERENCES %I.water_distribution_routes(id) ON DELETE CASCADE` |
| `warehouse_id` | `INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `delivery_type` | `VARCHAR(20) NOT NULL CHECK (delivery_type IN ('full', 'refill', 'return'))` |
| `idempotency_key` | `VARCHAR(100) NOT NULL UNIQUE` |
| `notes` | `TEXT` |
| `created_by` | `UUID` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_distribution_route_items`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 878

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `route_id` | `UUID NOT NULL REFERENCES %I.water_distribution_routes(id) ON DELETE CASCADE` |
| `container_id` | `INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT` |
| `quantity_sent` | `INTEGER NOT NULL CHECK (quantity_sent > 0)` |
| `quantity_returned` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_returned >= 0)` |
| `quantity_sold` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_sold >= 0)` |
| `quantity_loaned` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_loaned >= 0)` |
| `quantity_lost` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_lost >= 0)` |
| `quantity_broken` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_broken >= 0)` |
| `quantity_decommissioned` | `INTEGER NOT NULL DEFAULT 0 CHECK (quantity_decommissioned >= 0)` |

## `water_distribution_routes`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 863

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `route_date` | `DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'America/Guayaquil')::date)` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled', 'cancelled'))` |
| `opened_by` | `UUID` |
| `opened_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |
| `settled_at` | `TIMESTAMPTZ` |
| `notes` | `TEXT` |

## `water_distribution_settings`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 833

| Columna | Declaraci?n |
|---|---|
| `id` | `SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1)` |
| `default_product_id` | `UUID REFERENCES %I.products(id) ON DELETE SET NULL` |
| `default_container_id` | `INTEGER REFERENCES %I.water_containers(id) ON DELETE SET NULL` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_distributor_bonus_ledger`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 964

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `branch_id` | `INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT` |
| `route_id` | `UUID REFERENCES %I.water_distribution_routes(id) ON DELETE RESTRICT` |
| `entry_type` | `VARCHAR(16) NOT NULL CHECK (entry_type IN ('accrual', 'redemption'))` |
| `eligible_units` | `INTEGER NOT NULL` |
| `bonus_quantity` | `INTEGER NOT NULL DEFAULT 0 CHECK (bonus_quantity >= 0)` |
| `product_id` | `UUID REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `warehouse_id` | `INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT` |
| `idempotency_key` | `VARCHAR(100)` |
| `created_by` | `UUID` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_distributor_bonus_settings`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 956

| Columna | Declaraci?n |
|---|---|
| `branch_id` | `INTEGER PRIMARY KEY REFERENCES %I.branches(id) ON DELETE CASCADE` |
| `bonus_product_id` | `UUID REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `updated_by` | `UUID` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `water_pos_sales`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 1358

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `route_id` | `UUID REFERENCES %I.water_distribution_routes(id) ON DELETE SET NULL` |
| `order_id` | `UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL` |
| `customer_id` | `UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT` |
| `created_by` | `UUID` |
| `branch_id` | `INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL` |
| `emission_point_id` | `INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL` |
| `product_id` | `UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT` |
| `container_id` | `INTEGER REFERENCES %I.water_containers(id) ON DELETE RESTRICT` |
| `cart` | `JSONB NOT NULL DEFAULT '[]'::jsonb` |
| `total` | `NUMERIC(12,2) NOT NULL DEFAULT 0` |
| `status` | `VARCHAR(20) NOT NULL DEFAULT 'paid'` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` |

## `worked_hours`
Declaraciones: 1; ubicaci?n aproximada de bloque(s) SQL: 3304

| Columna | Declaraci?n |
|---|---|
| `id` | `UUID PRIMARY KEY DEFAULT gen_random_uuid()` |
| `employee_id` | `UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE` |
| `worked_date` | `DATE NOT NULL` |
| `hours` | `NUMERIC(6,2) NOT NULL DEFAULT 0` |
| `notes` | `TEXT` |
| `created_at` | `TIMESTAMP DEFAULT CURRENT_TIMESTAMP` |
