-- ============================================================================
-- Helper: debe definirse ANTES de la funcion principal (runtime resolution)
-- ============================================================================
CREATE OR REPLACE FUNCTION ANY_MATCH(arr VARCHAR[], val VARCHAR)
RETURNS BOOLEAN AS $$
BEGIN
  RETURN val = ANY(arr);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION public.provision_business_tenant(
  p_request_id UUID,
  p_schema_name TEXT,
  p_modules TEXT[]
) RETURNS TABLE(success BOOLEAN, message TEXT) AS $wrapper$
DECLARE
  v_business_id UUID;
  v_creator_user_id UUID;
  v_step_success BOOLEAN;
  v_step_message TEXT;
BEGIN
  SELECT provisioned_business_id, user_id
    INTO v_business_id, v_creator_user_id
  FROM public.business_registration_requests
  WHERE id = p_request_id;

  IF v_business_id IS NULL OR v_creator_user_id IS NULL THEN
    RETURN QUERY SELECT FALSE, 'Approved business/user mapping not found';
    RETURN;
  END IF;

  SELECT step.success, step.message
    INTO v_step_success, v_step_message
  FROM public.provision_business_tenant_structure(
    v_business_id, p_schema_name, p_modules
  ) AS step;

  IF NOT COALESCE(v_step_success, FALSE) THEN
    RETURN QUERY SELECT FALSE, COALESCE(v_step_message, 'Tenant structure provision failed');
    RETURN;
  END IF;

  SELECT step.success, step.message
    INTO v_step_success, v_step_message
  FROM public.provision_business_tenant_seed(
    v_business_id, p_schema_name, v_creator_user_id
  ) AS step;

  IF NOT COALESCE(v_step_success, FALSE) THEN
    RETURN QUERY SELECT FALSE, COALESCE(v_step_message, 'Tenant seed provision failed');
    RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, 'Provisioned successfully';
END;
$wrapper$ LANGUAGE plpgsql;


-- ============================================================================
-- IDON CONTROL: PROVISION BUSINESS TENANT
-- Purpose: Create tenant schema + all module tables after business approval
-- ============================================================================

CREATE OR REPLACE FUNCTION public.provision_business_tenant_legacy(
  p_request_id  UUID,
  p_schema_name VARCHAR,
  p_modules     VARCHAR[] DEFAULT ARRAY['pos']
)
RETURNS JSONB AS $$
DECLARE
  v_result      JSONB    := '{}'::jsonb;
  v_table_count INT      := 0;
  v_request     RECORD;
  v_modules     VARCHAR[];
  v_constraint_name TEXT;
  v_expected_modules TEXT[];
  v_existing_modules TEXT[];
  v_manifest_exists BOOLEAN := FALSE;
  v_schema_has_objects BOOLEAN := FALSE;
  v_existing_version INTEGER;
  v_existing_table_count INTEGER;
  v_existing_provisioned_at TIMESTAMPTZ;
  v_stored_signature TEXT;
  v_current_signature TEXT;
  v_signature_sql TEXT;
  v_expense_id_type TEXT;
  v_migration_reconcile BOOLEAN :=
    COALESCE(current_setting('idon.migration_reconcile', TRUE) = 'on', FALSE);
BEGIN
  -- ═══════════════════════════════════════════════════════════════════════════════
  -- 1. VALIDAR SOLICITUD APROBADA
  -- ═══════════════════════════════════════════════════════════════════════════════
  --
  --   Propósito:
  --   Verificar que la solicitud de registro del negocio existe y ha sido
  --   aprobada por un administrador (status = 'approved'). Esta es la puerta
  --   de entrada al proceso de provisionamiento: solo se crea un tenant para
  --   negocios que han pasado el flujo de aprobación.
  --
  --   Tabla fuente:
  --   public.business_registration_requests — contiene todas las solicitudes 
  --   de registro, con su estado, datos del negocio y del propietario.
  --
  --   Lógica:
  --   1. Se busca la solicitud por su UUID (p_request_id).
  --   2. Se exige que el campo 'status' sea exactamente 'approved'.
  --   3. Si no se encuentra o no está aprobada, la función retorna un JSON
  --      de error y aborta (no se crea el esquema ni las tablas).
  --
  --   Seguridad:
  --   Evita que se provisionen negocios no verificados o en estado
  --   'pending' / 'rejected'. El flujo correcto es:
  --      Solicitud (pending) → Revisión por admin → Aprobación → Provisionamiento.
  --
  --   Datos que se recuperan:
  --   Toda la fila se almacena en la variable v_request (RECORD). De ella se
  --   extraerá más adelante el nombre comercial (business_name) para insertarlo
  --   en business_profile.
  --
  --   Si falla:
  --   La función termina inmediatamente devolviendo:
  --     { "success": false, "error": "Request not found or not in approved status" }
  --   y no se realiza ningún cambio en la base de datos (transacción no iniciada aún).
  --
  -- ═══════════════════════════════════════════════════════════════════════════════

  SELECT * INTO v_request
  FROM public.business_registration_requests
  WHERE id = p_request_id AND status = 'approved';

  IF NOT FOUND THEN
    IF NOT v_migration_reconcile THEN
      RETURN jsonb_build_object('success', false,
        'error', 'Request not found or not in approved status');
    END IF;

    SELECT b.name AS business_name, b.id AS provisioned_business_id, bu.user_id
      INTO v_request
    FROM public.businesses b
    JOIN public.business_users bu ON bu.business_id = b.id
    WHERE b.schema_name = p_schema_name
      AND bu.is_owner = TRUE
      AND bu.is_active = TRUE
    ORDER BY bu.user_id
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false,
        'error', 'Business or active owner not found for tenant schema');
    END IF;
  END IF;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- 2. CREAR SCHEMA
  -- ═══════════════════════════════════════════════════════════════════════════════
  --
  --   Propósito:
  --   Crear un esquema PostgreSQL con el nombre proporcionado (p_schema_name)
  --   que servirá como contenedor aislado para todas las tablas, funciones,
  --   tipos y datos del negocio (tenant). Es el primer paso físico para
  --   separar los datos de cada cliente en la arquitectura multi-tenant.
  --
  --   Detalle técnico:
  --   Se usa "CREATE SCHEMA IF NOT EXISTS" con el identificador escapado
  --   mediante format('%I', p_schema_name) para prevenir inyección SQL y
  --   garantizar que el nombre sea válido.
  --
  --   Manejo de errores:
  --   La operación se ejecuta dentro de un bloque EXCEPTION para capturar
  --   cualquier fallo (ej: nombre de esquema inválido, permisos insuficientes).
  --   Si ocurre un error, la función retorna un JSON de error con el mensaje
  --   SQLERRM y aborta la ejecución. El resto de pasos no se ejecutarán.
  --
  --   Registro en resultado:
  --   Si la creación es exitosa, se agrega la clave "schema_created": true
  --   al objeto JSON v_result, que se devolverá al final.
  --
  --   La idempotencia no depende solamente de "IF NOT EXISTS": antes de
  --   crear objetos se valida el manifiesto y la firma estructural. Un schema
  --   existente sin manifiesto o con diferencias incompatibles se rechaza.
  --
  -- ═══════════════════════════════════════════════════════════════════════════════

  BEGIN
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', p_schema_name);
    v_result := v_result || jsonb_build_object('schema_created', true);
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false,
      'error', 'Schema creation failed: ' || SQLERRM);
  END;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- 3. RESOLVER DEPENDENCIAS ENTRE MÓDULOS
  -- ═══════════════════════════════════════════════════════════════════════════════
  --
  --   Propósito:
  --   Asegurar que la lista de módulos solicitados (p_modules) incluya todos
  --   los módulos necesarios para que las claves foráneas (FOREIGN KEY) no
  --   fallen al momento de crear las tablas. El negocio puede solicitar solo
  --   el módulo "purchases", pero el sistema automáticamente agrega "suppliers"
  --   porque es un requisito técnico.
  --
  --   Lógica de dependencias:
  --   1. purchases → requiere suppliers (FK a suppliers.id)
  --      Si 'purchases' está en la lista pero 'suppliers' no, se agrega.
  --
  --   2. kitchen, tables, delivery, einvoicing, orders, retail → requieren pos
  --      Todos estos módulos tienen una clave foránea hacia pos_orders.id.
  --      Si alguno de ellos está presente y 'pos' no, se agrega 'pos'.
  --
  --   Variable de trabajo:
  --   v_modules es una copia mutable de p_modules. Sobre ella se aplican
  --   las adiciones necesarias antes de continuar con la creación de tablas.
  --
  --   Función auxiliar:
  --   ANY_MATCH(arr, val) — devuelve TRUE si 'val' existe en el array 'arr'.
  --   Es un helper PL/pgSQL definido al inicio del archivo para simplificar
  --   las condiciones IF ... THEN.
  --
  --   Idempotencia y orden:
  --   Este paso es puramente de pre-procesamiento. No modifica la base de
  --   datos, solo ajusta la lista de módulos. La función es idempotente:
  --   ejecutarla varias veces con los mismos argumentos produce el mismo
  --   v_modules final.
  --
  --   Ejemplo práctico:
  --   Si se solicita p_modules = ['pos', 'purchases']:
  --     - 'purchases' está → se verifica 'suppliers' → se agrega
  --     - Resultado final: ['pos', 'purchases', 'suppliers']
  --
  --   Si se solicita p_modules = ['kitchen']:
  --     - 'kitchen' está → 'pos' no está → se agrega 'pos'
  --     - Resultado final: ['kitchen', 'pos']
  --
  -- ═══════════════════════════════════════════════════════════════════════════════

   v_modules := p_modules;

  -- purchases requiere suppliers como FK target
  IF ANY_MATCH(v_modules, 'purchases') AND NOT ANY_MATCH(v_modules, 'suppliers') THEN
    v_modules := array_append(v_modules, 'suppliers');
  END IF;

  IF ANY_MATCH(v_modules, 'purchases') AND NOT ANY_MATCH(v_modules, 'inventory') THEN
    v_modules := array_append(v_modules, 'inventory');
  END IF;

  -- kitchen, tables, delivery, einvoicing, orders y retail requieren pos (pos_orders FK)
  IF (ANY_MATCH(v_modules, 'kitchen')    OR
      ANY_MATCH(v_modules, 'tables')     OR
      ANY_MATCH(v_modules, 'delivery')   OR
      ANY_MATCH(v_modules, 'einvoicing') OR
      ANY_MATCH(v_modules, 'orders')     OR
      ANY_MATCH(v_modules, 'retail'))
     AND NOT ANY_MATCH(v_modules, 'pos') THEN
    v_modules := array_append(v_modules, 'pos');
  END IF;


  -- accounting requiere einvoicing (facturación electrónica) para contabilidad completa
  IF ANY_MATCH(v_modules, 'accounting') AND NOT ANY_MATCH(v_modules, 'einvoicing') THEN
    v_modules := array_append(v_modules, 'einvoicing');
  END IF;

  SELECT COALESCE(array_agg(DISTINCT requested.module ORDER BY requested.module), ARRAY[]::TEXT[])
    INTO v_expected_modules
    FROM unnest(v_modules::TEXT[]) AS requested(module);

  v_signature_sql := $schema_signature$
    SELECT md5(COALESCE(string_agg(definition, E'\n' ORDER BY definition), ''))
    FROM (
      SELECT 'relation|' || c.relname || '|' || c.relkind::text AS definition
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
        AND c.relname <> 'tenant_provisioning_manifest'
      UNION ALL
      SELECT 'column|' || table_name || '|' || column_name || '|' ||
             ordinal_position::TEXT || '|' || data_type || '|' ||
             udt_schema || '.' || udt_name || '|' || is_nullable || '|' ||
             COALESCE(column_default, '')
      FROM information_schema.columns
      WHERE table_schema = $1
        AND table_name <> 'tenant_provisioning_manifest'
      UNION ALL
      SELECT 'index|' || tablename || '|' || indexname || '|' || indexdef
      FROM pg_catalog.pg_indexes
      WHERE schemaname = $1
        AND tablename <> 'tenant_provisioning_manifest'
      UNION ALL
      SELECT 'constraint|' || rel.relname || '|' || con.conname || '|' ||
             pg_catalog.pg_get_constraintdef(con.oid, TRUE)
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = $1
        AND rel.relname <> 'tenant_provisioning_manifest'
      UNION ALL
      SELECT 'trigger|' || rel.relname || '|' || tg.tgname || '|' ||
             pg_catalog.pg_get_triggerdef(tg.oid, TRUE)
      FROM pg_catalog.pg_trigger tg
      JOIN pg_catalog.pg_class rel ON rel.oid = tg.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = $1
        AND NOT tg.tgisinternal
      UNION ALL
      SELECT 'function|' || proc.proname || '|' ||
             pg_catalog.pg_get_function_identity_arguments(proc.oid) || '|' ||
             pg_catalog.pg_get_functiondef(proc.oid)
      FROM pg_catalog.pg_proc proc
      JOIN pg_catalog.pg_namespace n ON n.oid = proc.pronamespace
      WHERE n.nspname = $1
      UNION ALL
      SELECT 'enum|' || typ.typname || '|' ||
             string_agg(enum.enumlabel, ',' ORDER BY enum.enumsortorder)
      FROM pg_catalog.pg_type typ
      JOIN pg_catalog.pg_namespace n ON n.oid = typ.typnamespace
      JOIN pg_catalog.pg_enum enum ON enum.enumtypid = typ.oid
      WHERE n.nspname = $1
      GROUP BY typ.typname
      UNION ALL
      SELECT 'sequence|' || cls.relname || '|' || seq.seqtypid::regtype::TEXT || '|' ||
             seq.seqstart::TEXT || '|' || seq.seqincrement::TEXT || '|' ||
             seq.seqmin::TEXT || '|' || seq.seqmax::TEXT || '|' ||
             seq.seqcache::TEXT || '|' || seq.seqcycle::TEXT
      FROM pg_catalog.pg_sequence seq
      JOIN pg_catalog.pg_class cls ON cls.oid = seq.seqrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = cls.relnamespace
      WHERE n.nspname = $1
    ) schema_objects
  $schema_signature$;

  SELECT to_regclass(format('%I.%I', p_schema_name, 'tenant_provisioning_manifest')) IS NOT NULL
    INTO v_manifest_exists;

  IF v_manifest_exists THEN
    EXECUTE format(
      'SELECT provisioner_version, modules, schema_signature, tables_created, provisioned_at
       FROM %I.tenant_provisioning_manifest
       WHERE singleton = TRUE',
      p_schema_name)
      INTO v_existing_version, v_existing_modules, v_stored_signature,
           v_existing_table_count, v_existing_provisioned_at;
    EXECUTE v_signature_sql INTO v_current_signature USING p_schema_name;
    IF NOT v_migration_reconcile THEN
      IF v_existing_version IS DISTINCT FROM 3 OR
         v_existing_modules IS DISTINCT FROM v_expected_modules OR
         v_current_signature IS DISTINCT FROM v_stored_signature THEN
        RAISE EXCEPTION
          'Tenant schema % does not match its provisioning manifest; refusing to mutate it',
          p_schema_name
          USING ERRCODE = '55000';
      END IF;
      RETURN jsonb_build_object(
        'success', TRUE,
        'schema_name', p_schema_name,
        'tables_created', v_existing_table_count,
        'modules_enabled', v_existing_modules,
        'provisioned_at', v_existing_provisioned_at,
        'idempotent', TRUE
      );
    END IF;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = p_schema_name
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    UNION ALL
    SELECT 1
    FROM pg_catalog.pg_proc proc
    JOIN pg_catalog.pg_namespace n ON n.oid = proc.pronamespace
    WHERE n.nspname = p_schema_name
    UNION ALL
    SELECT 1
    FROM pg_catalog.pg_type typ
    JOIN pg_catalog.pg_namespace n ON n.oid = typ.typnamespace
    WHERE n.nspname = p_schema_name
      AND typ.typtype IN ('e', 'd')
  ) INTO v_schema_has_objects;

  IF v_schema_has_objects AND NOT v_migration_reconcile THEN
    RAISE EXCEPTION
      'Tenant schema % is non-empty and has no provisioning manifest; refusing to treat it as new',
      p_schema_name
      USING ERRCODE = '55000';
  END IF;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- 4. ENUMS DEL TENANT
  -- ═══════════════════════════════════════════════════════════════════════════════
  --
  --    Propósito: Crear tipos ENUM para estandarizar valores como estados de
  --    órdenes, pagos y roles de usuario dentro del esquema del tenant.
  --
  --    Nota: Se usa EXCEPTION WHEN duplicate_object THEN NULL; para que la
  --    función sea idempotente (no falle si el ENUM ya existe).
  --
  -- ═══════════════════════════════════════════════════════════════════════════════
    
  BEGIN
    EXECUTE format('CREATE TYPE %I.order_status AS ENUM (''draft'',''pending'',''sent'',''completed'',''paid'',''cancelled'')', p_schema_name);
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    EXECUTE format('CREATE TYPE %I.payment_status AS ENUM (''pending'',''completed'',''failed'',''refunded'')', p_schema_name);
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    EXECUTE format('CREATE TYPE %I.user_role AS ENUM (''admin'',''manager'',''staff'',''viewer'',''client'')', p_schema_name);
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- 5. TABLAS CORE (siempre se crean)
  -- ═══════════════════════════════════════════════════════════════════════════════
  --
  --    Propósito: Crear las tablas mínimas que todo negocio necesita, sin
  --    importar qué módulos tenga activos:
  --      roles, settings, business_profile, customers, categories, users,
  --      products, audit_logs
  --
  --    Orden: Las tablas sin FK se crean primero, luego las que dependen de ellas.
  --    Ej: roles → users (FK a roles.id)
  --        categories → products (FK a categories.id)
  --
  -- ═══════════════════════════════════════════════════════════════════════════════

  -- ── roles (sin FK) ────── Almacena roles personalizados con permisos en JSONB.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.roles (
      id          SERIAL PRIMARY KEY,
      name        VARCHAR(50)  NOT NULL UNIQUE,
      description TEXT,
      permissions JSONB        DEFAULT ''[]''::jsonb,
      created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name);
  v_table_count := v_table_count + 1;


-- ── users (FK → roles) ────── Usuarios del negocio con credenciales y rol asociado.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.users (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email         VARCHAR(255) NOT NULL UNIQUE,
      password_hash VARCHAR(255) NOT NULL,
      first_name    VARCHAR(100),
      last_name     VARCHAR(100),
      role_id       INT REFERENCES %I.roles(id) ON DELETE RESTRICT,
      is_active     BOOLEAN   DEFAULT true,
      last_login_at TIMESTAMP,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;

  -- Shared notification storage is provisioned only when either module is selected.
  IF ANY_MATCH(v_modules, 'inbox') OR ANY_MATCH(v_modules, 'notifications') THEN
  BEGIN
    EXECUTE format(
      'CREATE TYPE %I.notification_type AS ENUM (
        ''INVENTORY_LOW_STOCK'', ''INVENTORY_OUT_OF_STOCK'', ''SALE_COMPLETED'',
        ''SRI_INVOICE_AUTHORIZED'', ''SRI_INVOICE_REJECTED'', ''PAYMENT_DUE'',
        ''SUBSCRIPTION_SUSPENDED'', ''SYSTEM_ANNOUNCEMENT'', ''CUSTOM''
      )',
      p_schema_name
    );
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    EXECUTE format(
      'CREATE TYPE %I.notification_category AS ENUM (''OPERATIONAL'', ''ACCOUNT'', ''SYSTEM'')',
      p_schema_name
    );
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    EXECUTE format(
      'CREATE TYPE %I.notification_severity AS ENUM (''CRITICAL'', ''WARNING'', ''INFO'', ''SUCCESS'')',
      p_schema_name
    );
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;
  BEGIN
    EXECUTE format(
      'CREATE TYPE %I.notification_audience AS ENUM (''USER'', ''ROLE'', ''TENANT'')',
      p_schema_name
    );
  EXCEPTION WHEN duplicate_object THEN NULL;
  END;

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID REFERENCES %1$I.users(id) ON DELETE CASCADE,
      type %1$I.notification_type NOT NULL,
      category %1$I.notification_category NOT NULL DEFAULT 'OPERATIONAL',
      severity %1$I.notification_severity NOT NULL DEFAULT 'INFO',
      audience %1$I.notification_audience NOT NULL DEFAULT 'TENANT',
      title VARCHAR(200) NOT NULL,
      message TEXT NOT NULL,
      content TEXT,
      details JSONB NOT NULL DEFAULT '{}'::JSONB,
      action_url TEXT,
      image_url TEXT,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      read_at TIMESTAMPTZ,
      sent_at TIMESTAMPTZ,
      created_by UUID REFERENCES %1$I.users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      idempotency_key VARCHAR(200),
      CHECK (expires_at IS NULL OR expires_at >= created_at)
    )
  $inbox$, p_schema_name);

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.notification_recipients (
      notification_id UUID NOT NULL
        REFERENCES %1$I.notifications(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES %1$I.users(id) ON DELETE CASCADE,
      is_read BOOLEAN NOT NULL DEFAULT FALSE,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (notification_id, user_id),
      CHECK ((is_read AND read_at IS NOT NULL) OR
             (NOT is_read AND read_at IS NULL))
    )
  $inbox$, p_schema_name);

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.notification_preferences (
      user_id UUID NOT NULL REFERENCES %1$I.users(id) ON DELETE CASCADE,
      type %1$I.notification_type NOT NULL,
      in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      push_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      email_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, type)
    )
  $inbox$, p_schema_name);

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.system_announcement_reads (
      announcement_id UUID NOT NULL
        REFERENCES public.system_announcements(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES %1$I.users(id) ON DELETE CASCADE,
      read_at TIMESTAMPTZ,
      dismissed_at TIMESTAMPTZ,
      PRIMARY KEY (user_id, announcement_id)
    )
  $inbox$, p_schema_name);

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.notification_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      notification_id UUID NOT NULL
        REFERENCES %1$I.notifications(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES %1$I.users(id) ON DELETE CASCADE,
      business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      delivered_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (notification_id, user_id)
    )
  $inbox$, p_schema_name);

  EXECUTE format($inbox$
    CREATE TABLE IF NOT EXISTS %1$I.notification_email_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      notification_id UUID NOT NULL
        REFERENCES %1$I.notifications(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES %1$I.users(id) ON DELETE CASCADE,
      business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      delivered_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (notification_id, user_id)
    )
  $inbox$, p_schema_name);

  EXECUTE format('CREATE INDEX IF NOT EXISTS notifications_recent_idx ON %I.notifications (created_at DESC, id DESC)', p_schema_name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS notification_recipients_user_read_idx ON %I.notification_recipients (user_id, is_read, notification_id)', p_schema_name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS notification_recipients_unread_idx ON %I.notification_recipients (user_id, notification_id) WHERE is_read = FALSE', p_schema_name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS system_announcement_reads_user_idx ON %I.system_announcement_reads (user_id, announcement_id)', p_schema_name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS notification_outbox_pending_idx ON %I.notification_outbox (available_at, created_at) WHERE delivered_at IS NULL', p_schema_name);
  EXECUTE format('CREATE INDEX IF NOT EXISTS notification_email_outbox_pending_idx ON %I.notification_email_outbox (available_at, created_at) WHERE delivered_at IS NULL', p_schema_name);
  v_table_count := v_table_count + 6;
  END IF;


  -- ── settings (sin FK) -───── Configuración general del negocio en formato clave-valor.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.settings (
      key         VARCHAR(100) PRIMARY KEY,
      value       TEXT,
      data_type   VARCHAR(50),
      description TEXT,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name);
  v_table_count := v_table_count + 1;


  -- ── business_profile (sin FK) ── Datos legales y fiscales del negocio (solo una fila).
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.business_profile (
      id                  INT PRIMARY KEY DEFAULT 1,
      legal_name          VARCHAR(255) NOT NULL,
      tax_id              VARCHAR(50),
      email               VARCHAR(255),
      phone               VARCHAR(20),
      address             TEXT,
      city                VARCHAR(100),
      province            VARCHAR(100),
      establishment_code  VARCHAR(20),
      emission_point_code VARCHAR(20),
      sri_environment     VARCHAR(20) DEFAULT ''test'',
      invoice_sequences   JSONB       DEFAULT ''{}''::jsonb,
      logo_url            VARCHAR(500),
      website             VARCHAR(255),
      created_at          TIMESTAMP   DEFAULT CURRENT_TIMESTAMP,
      updated_at          TIMESTAMP   DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT only_one_row CHECK (id = 1)
    )', p_schema_name);
  v_table_count := v_table_count + 1;

  -- ── Sucursales, puntos de emisión y secuencias SRI (tablas base del tenant).
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.branches (
      id                    SERIAL PRIMARY KEY,
      code                  VARCHAR(20) NOT NULL UNIQUE,
      name                  VARCHAR(150) NOT NULL,
      address               TEXT,
      phone                 VARCHAR(50),
      sri_establishment_code VARCHAR(3),
      active                BOOLEAN NOT NULL DEFAULT TRUE,
      created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )', p_schema_name);
  v_table_count := v_table_count + 1;

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.warehouses (
      id          SERIAL PRIMARY KEY,
      code        VARCHAR(20) NOT NULL,
      name        VARCHAR(150) NOT NULL,
      type        VARCHAR(20) NOT NULL,
      branch_id   INTEGER,
      description TEXT,
      active      BOOLEAN NOT NULL DEFAULT TRUE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT warehouses_type_check
        CHECK (type IN (''CENTRAL'', ''SUCURSAL'', ''ADICIONAL'')),
      CONSTRAINT warehouses_branch_type_check
        CHECK (
          (type = ''CENTRAL'' AND branch_id IS NULL)
          OR (type = ''SUCURSAL'' AND branch_id IS NOT NULL)
          OR type = ''ADICIONAL''
        ),
      CONSTRAINT warehouses_central_active_check
        CHECK (type <> ''CENTRAL'' OR active = TRUE),
      CONSTRAINT warehouses_branch_id_fkey
        FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE RESTRICT,
      CONSTRAINT warehouses_code_format_check
        CHECK (code = UPPER(BTRIM(code)) AND code <> '''')
    )', p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS warehouses_code_ci_uq
     ON %I.warehouses (UPPER(code))',
    p_schema_name
  );
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS warehouses_single_central_uq
     ON %I.warehouses (type) WHERE type = ''CENTRAL''',
    p_schema_name
  );
  EXECUTE format(
    'INSERT INTO %I.warehouses (code, name, type, description)
     SELECT ''CENTRAL'', ''Bodega Central'', ''CENTRAL'', ''Bodega central del negocio''
     WHERE NOT EXISTS (
       SELECT 1 FROM %I.warehouses WHERE type = ''CENTRAL''
     )
     ON CONFLICT DO NOTHING',
    p_schema_name, p_schema_name
  );
  EXECUTE format('
    CREATE OR REPLACE FUNCTION %I.guard_warehouse_identity()
    RETURNS TRIGGER LANGUAGE plpgsql AS $func$
    BEGIN
      IF TG_OP = ''DELETE'' AND OLD.type = ''CENTRAL'' THEN
        RAISE EXCEPTION ''The central warehouse cannot be deleted''
          USING ERRCODE = ''23514'';
      END IF;
      IF TG_OP = ''UPDATE'' AND NEW.type IS DISTINCT FROM OLD.type THEN
        RAISE EXCEPTION ''Warehouse type is stable and cannot be changed''
          USING ERRCODE = ''23514'';
      END IF;
      IF TG_OP = ''DELETE'' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END;
    $func$', p_schema_name);
  EXECUTE format(
    'DROP TRIGGER IF EXISTS warehouses_guard_identity ON %I.warehouses',
    p_schema_name
  );
  EXECUTE format('
    CREATE TRIGGER warehouses_guard_identity
    BEFORE UPDATE OF type OR DELETE ON %I.warehouses
    FOR EACH ROW
    EXECUTE FUNCTION %I.guard_warehouse_identity()',
    p_schema_name, p_schema_name
  );
  EXECUTE format('
    CREATE OR REPLACE FUNCTION %I.guard_active_warehouse_reference()
    RETURNS TRIGGER LANGUAGE plpgsql AS $func$
    DECLARE
      v_warehouse_active BOOLEAN;
    BEGIN
      IF NEW.warehouse_id IS NULL THEN
        RETURN NEW;
      END IF;
      SELECT active INTO v_warehouse_active
        FROM %I.warehouses
       WHERE id = NEW.warehouse_id
       FOR SHARE;
      IF NOT FOUND OR v_warehouse_active IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION ''Warehouse must exist and be active''
          USING ERRCODE = ''23514'';
      END IF;
      RETURN NEW;
    END;
    $func$',
    p_schema_name, p_schema_name
  );
  EXECUTE format('
    CREATE OR REPLACE FUNCTION %I.guard_central_receipt_warehouse()
    RETURNS TRIGGER LANGUAGE plpgsql AS $func$
    DECLARE
      v_warehouse_type TEXT;
      v_warehouse_active BOOLEAN;
    BEGIN
      IF NEW.destination_warehouse_id IS NULL THEN
        RETURN NEW;
      END IF;
      SELECT type, active
        INTO v_warehouse_type, v_warehouse_active
        FROM %I.warehouses
       WHERE id = NEW.destination_warehouse_id
       FOR SHARE;
      IF NOT FOUND
         OR v_warehouse_type IS DISTINCT FROM ''CENTRAL''
         OR v_warehouse_active IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION ''Purchase receipt destination must be the active central warehouse''
          USING ERRCODE = ''23514'';
      END IF;
      RETURN NEW;
    END;
    $func$',
    p_schema_name, p_schema_name
  );
  EXECUTE format('
    CREATE OR REPLACE FUNCTION %I.guard_active_transfer_warehouses()
    RETURNS TRIGGER LANGUAGE plpgsql AS $func$
    DECLARE
      v_from_active BOOLEAN;
      v_to_active BOOLEAN;
    BEGIN
      IF NEW.from_warehouse_id IS NULL AND NEW.to_warehouse_id IS NULL THEN
        RETURN NEW;
      END IF;
      SELECT active INTO v_from_active
        FROM %I.warehouses
       WHERE id = NEW.from_warehouse_id
       FOR SHARE;
      SELECT active INTO v_to_active
        FROM %I.warehouses
       WHERE id = NEW.to_warehouse_id
       FOR SHARE;
      IF v_from_active IS DISTINCT FROM TRUE
         OR v_to_active IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION ''Transfer warehouses must exist and be active''
          USING ERRCODE = ''23514'';
      END IF;
      RETURN NEW;
    END;
    $func$',
    p_schema_name, p_schema_name, p_schema_name
  );
  v_table_count := v_table_count + 1;

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.emission_points (
      id              SERIAL PRIMARY KEY,
      branch_id       INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE,
      code            VARCHAR(3) NOT NULL,
      description     VARCHAR(150),
      sri_environment VARCHAR(2) NOT NULL DEFAULT ''1'',
      is_default      BOOLEAN NOT NULL DEFAULT FALSE,
      active          BOOLEAN NOT NULL DEFAULT TRUE,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (branch_id, code)
    )', p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.sri_sequences (
      id                SERIAL PRIMARY KEY,
      emission_point_id INTEGER NOT NULL REFERENCES %I.emission_points(id) ON DELETE CASCADE,
      document_type     VARCHAR(2) NOT NULL,
      current_sequence  INTEGER NOT NULL DEFAULT 0,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (emission_point_id, document_type)
    )', p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.user_branch_assignments (
      user_id    UUID NOT NULL REFERENCES %I.users(id) ON DELETE CASCADE,
      branch_id  INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, branch_id)
    )', p_schema_name, p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_user_branch_assignments_branch_idx
     ON %I.user_branch_assignments (branch_id)',
    p_schema_name, p_schema_name
  );
  v_table_count := v_table_count + 1;


  -- ── customers (sin FK) ────── Clientes del negocio con nombre, email, teléfono y documento.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.customers (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name            VARCHAR(255) NOT NULL,
      email           VARCHAR(255),
      phone           VARCHAR(20),
      document_type   VARCHAR(20)  DEFAULT ''cedula'',
      document_number VARCHAR(50)  UNIQUE,
      address         TEXT,
      notes           TEXT,
      is_active       BOOLEAN   DEFAULT true,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_customers_document_number_idx ON %I.customers (document_number)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_customers_name_idx ON %I.customers (name)',
    p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;


  -- ── categories (sin FK) ──── Categorías de productos para organizar el catálogo.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.categories (
      id          SERIAL PRIMARY KEY,
      name        VARCHAR(100) NOT NULL UNIQUE,
      description VARCHAR(250),
      is_active   BOOLEAN   DEFAULT true,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_categories_name_idx ON %I.categories (name)',
    p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;


  -- ── products (FK → categories) ── Productos: código, nombre, precios, stock e impuestos.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.products (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      code          VARCHAR(50)   NOT NULL UNIQUE,
      name          VARCHAR(255)  NOT NULL,
      description   TEXT,
      category_id   INT REFERENCES %I.categories(id) ON DELETE SET NULL,
      unit_cost     NUMERIC(12,2) DEFAULT 0,
      selling_price NUMERIC(12,2) NOT NULL,
      tax_rate      NUMERIC(5,2)  DEFAULT 0,
      is_taxable    NUMERIC(5,2)  DEFAULT 0 NOT NULL,
      is_active     BOOLEAN       DEFAULT true,
      sku           VARCHAR(100),
      barcode       VARCHAR(100),
      stock         NUMERIC(14,3) DEFAULT 0,
      min_stock     INT DEFAULT 0,
      product_type  VARCHAR(20)  DEFAULT ''COMMERCIAL'' NOT NULL,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_products_category_id_idx ON %I.products (category_id)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_products_is_active_idx ON %I.products (is_active)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_products_barcode_idx ON %I.products (barcode)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_products_sku_idx ON %I.products (sku)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_products_code_idx ON %I.products (code)',
    p_schema_name, p_schema_name);
  v_table_count := v_table_count + 1;


  
  -- ── audit_logs (user_id sin FK) ── Registro de auditoría de todas las acciones del sistema.
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.audit_logs (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     UUID,
      branch_id   INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
      table_name  VARCHAR(100),
      action      VARCHAR(20),
      record_id   UUID,
      old_values  JSONB,
      new_values  JSONB,
      description TEXT,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )', p_schema_name, p_schema_name);
  EXECUTE format(
    'ALTER TABLE %I.audit_logs ADD COLUMN IF NOT EXISTS branch_id INTEGER',
    p_schema_name);
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = to_regclass(format('%I.%I', p_schema_name, 'audit_logs'))
      AND conname = 'audit_logs_branch_id_fkey'
  ) THEN
    EXECUTE format(
      'ALTER TABLE %I.audit_logs
       ADD CONSTRAINT audit_logs_branch_id_fkey
       FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE SET NULL',
      p_schema_name, p_schema_name);
  END IF;
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_audit_logs_table_name_action_idx ON %I.audit_logs (table_name, action)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_audit_logs_created_at_desc_idx ON %I.audit_logs (created_at DESC)',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS audit_logs_branch_created_at_idx ON %I.audit_logs (branch_id, created_at DESC)',
    p_schema_name);
  v_table_count := v_table_count + 1;


  -- POS order collaborators reference employees even when the employees module
  -- is not separately enabled, so create this shared table before POS tables.
  IF ANY_MATCH(v_modules, 'employees') OR ANY_MATCH(v_modules, 'pos') OR
     ANY_MATCH(v_modules, 'activos_retornables') THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employees (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id         UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        full_name       VARCHAR(255) NOT NULL,
        email           VARCHAR(255),
        phone           VARCHAR(20),
        position        VARCHAR(100),
        department      VARCHAR(100),
        document_number VARCHAR(50),
        salary          NUMERIC(12,2),
        payment_type    VARCHAR(20) DEFAULT ''hourly'',
        hired_at        DATE,
        status          VARCHAR(20) DEFAULT ''active'',
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employee_branch_assignments (
        employee_id UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        branch_id   INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (employee_id, branch_id)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_employee_branch_assignments_branch_idx
       ON %I.employee_branch_assignments (branch_id)',
      p_schema_name, p_schema_name
    );
    v_table_count := v_table_count + 1;
  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- Water and commercial POS share the transactional POS and cash-register core.
  -- Water-only objects and commercial-only extensions remain separately gated.
  -- ═══════════════════════════════════════════════════════════════════════════════

  -- Either contract enables the shared POS sales structures.
  IF ANY_MATCH(v_modules, 'pos') OR ANY_MATCH(v_modules, 'activos_retornables') THEN

    IF ANY_MATCH(v_modules, 'activos_retornables') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_containers (
        id SERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        sku VARCHAR(100) NOT NULL UNIQUE,
        guarantee_price NUMERIC(12,2) NOT NULL DEFAULT 0,
        product_id UUID REFERENCES %I.products(id) ON DELETE SET NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name);


    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_containers_product_id_idx
       ON %I.water_containers (product_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distribution_settings (
        id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        default_product_id UUID REFERENCES %I.products(id) ON DELETE SET NULL,
        default_container_id INTEGER REFERENCES %I.water_containers(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      INSERT INTO %I.water_distribution_settings (id)
      VALUES (1)
      ON CONFLICT (id) DO NOTHING',
      p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_customer_balances (
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
        container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
        quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
        guarantee_balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (guarantee_balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (customer_id, container_id)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_customer_balances_customer_idx
       ON %I.water_customer_balances (customer_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 3;

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distribution_routes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT,
        branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
        route_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE ''America/Guayaquil'')::date),
        status VARCHAR(20) NOT NULL DEFAULT ''open''
          CHECK (status IN (''open'', ''settled'', ''cancelled'')),
        opened_by UUID,
        opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        settled_at TIMESTAMPTZ,
        notes TEXT
      )', p_schema_name, p_schema_name, p_schema_name);


    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distribution_route_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        route_id UUID NOT NULL REFERENCES %I.water_distribution_routes(id) ON DELETE CASCADE,
        container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
        quantity_sent INTEGER NOT NULL CHECK (quantity_sent > 0),
        quantity_returned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_returned >= 0),
        quantity_sold INTEGER NOT NULL DEFAULT 0 CHECK (quantity_sold >= 0),
        quantity_loaned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_loaned >= 0),
        quantity_lost INTEGER NOT NULL DEFAULT 0 CHECK (quantity_lost >= 0),
        quantity_broken INTEGER NOT NULL DEFAULT 0 CHECK (quantity_broken >= 0),
        quantity_decommissioned INTEGER NOT NULL DEFAULT 0 CHECK (quantity_decommissioned >= 0),
        CHECK (quantity_returned + quantity_sold + quantity_loaned + quantity_lost
             + quantity_broken + quantity_decommissioned <= quantity_sent),
        UNIQUE (route_id, container_id)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distribution_route_deliveries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        route_id UUID NOT NULL REFERENCES %I.water_distribution_routes(id) ON DELETE CASCADE,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        delivery_type VARCHAR(20) NOT NULL
          CHECK (delivery_type IN (''full'', ''refill'', ''return'')),
        idempotency_key VARCHAR(100) NOT NULL UNIQUE,
        notes TEXT,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distribution_delivery_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        delivery_id UUID NOT NULL
          REFERENCES %I.water_distribution_route_deliveries(id) ON DELETE CASCADE,
        product_id UUID REFERENCES %I.products(id) ON DELETE RESTRICT,
        product_name VARCHAR(255),
        product_code VARCHAR(50),
        container_id INTEGER NOT NULL
          REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
        container_name VARCHAR(150) NOT NULL,
        liquid_return_warehouse_id INTEGER
          REFERENCES %I.warehouses(id) ON DELETE SET NULL,
        liquid_quantity INTEGER NOT NULL DEFAULT 0 CHECK (liquid_quantity >= 0),
        liquid_quantity_returned INTEGER NOT NULL DEFAULT 0,
        container_issued INTEGER NOT NULL DEFAULT 0 CHECK (container_issued >= 0),
        container_returned INTEGER NOT NULL DEFAULT 0 CHECK (container_returned >= 0),
        unit_price NUMERIC(12,2) NOT NULL DEFAULT 0,
        tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
        unit_tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        line_total NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT water_distribution_delivery_items_liquid_returned_check
          CHECK (liquid_quantity_returned >= 0 AND liquid_quantity_returned <= liquid_quantity),
        CHECK (liquid_quantity > 0 OR container_issued > 0 OR container_returned > 0)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_routes_customer_opened_idx
       ON %I.water_distribution_routes (customer_id, opened_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_routes_branch_date_idx
       ON %I.water_distribution_routes (branch_id, route_date DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_route_items_route_idx
       ON %I.water_distribution_route_items (route_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_route_deliveries_route_idx
       ON %I.water_distribution_route_deliveries (route_id, created_at)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_delivery_items_delivery_idx
       ON %I.water_distribution_delivery_items (delivery_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distributor_bonus_settings (
        branch_id INTEGER PRIMARY KEY REFERENCES %I.branches(id) ON DELETE CASCADE,
        bonus_product_id UUID REFERENCES %I.products(id) ON DELETE RESTRICT,
        threshold_units INTEGER NOT NULL DEFAULT 100 CHECK (threshold_units > 0),
        reward_quantity INTEGER NOT NULL DEFAULT 10 CHECK (reward_quantity > 0),
        reward_products JSONB NOT NULL DEFAULT ''[]''::jsonb,
        updated_by UUID,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_distributor_bonus_ledger (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT,
        route_id UUID REFERENCES %I.water_distribution_routes(id) ON DELETE RESTRICT,
        entry_type VARCHAR(16) NOT NULL
          CHECK (entry_type IN (''accrual'', ''redemption'')),
        eligible_units INTEGER NOT NULL,
        bonus_quantity INTEGER NOT NULL DEFAULT 0 CHECK (bonus_quantity >= 0),
        product_id UUID REFERENCES %I.products(id) ON DELETE RESTRICT,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        idempotency_key VARCHAR(100),
        reward_items JSONB NOT NULL DEFAULT ''[]''::jsonb,
        created_by UUID,
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (
          (entry_type = ''accrual''
            AND route_id IS NOT NULL
            AND eligible_units > 0
            AND bonus_quantity = 0
            AND product_id IS NULL
            AND warehouse_id IS NULL
            AND idempotency_key IS NULL)
          OR
          (entry_type = ''redemption''
            AND route_id IS NULL
            AND eligible_units < 0
            AND bonus_quantity > 0
            AND product_id IS NOT NULL
            AND warehouse_id IS NOT NULL
            AND idempotency_key IS NOT NULL)
        )
      )',
      p_schema_name,
      p_schema_name,
      p_schema_name,
      p_schema_name,
      p_schema_name,
      p_schema_name);
    v_table_count := v_table_count + 2;

    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS water_bonus_ledger_route_accrual_uq
       ON %I.water_distributor_bonus_ledger (route_id)
       WHERE entry_type = ''accrual''',
      p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS water_bonus_ledger_idempotency_uq
       ON %I.water_distributor_bonus_ledger (branch_id, idempotency_key)
       WHERE entry_type = ''redemption'' AND idempotency_key IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS water_bonus_ledger_customer_idx
       ON %I.water_distributor_bonus_ledger (branch_id, customer_id, created_at DESC)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS water_bonus_ledger_date_idx
       ON %I.water_distributor_bonus_ledger (branch_id, created_at DESC)',
      p_schema_name);
    v_table_count := v_table_count + 4;

    END IF;

    IF ANY_MATCH(v_modules, 'pos') OR ANY_MATCH(v_modules, 'activos_retornables') THEN

    --- ── pos_daily_order_counter ── Para obtener el siguiente numero de orden.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.daily_order_counter (
        id SERIAL PRIMARY KEY,
        order_date DATE NOT NULL UNIQUE,
        last_number INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE ''America/Guayaquil''),
        updated_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE ''America/Guayaquil'')
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('
      CREATE INDEX IF NOT EXISTS %I_daily_order_counter_date_idx 
      ON %I.daily_order_counter (order_date DESC)',
      p_schema_name, p_schema_name);

    -- Función auxiliar para updated_at (si ya existe no importa, se reemplaza)
    EXECUTE format('
      CREATE OR REPLACE FUNCTION %I.update_updated_at_column()
      RETURNS TRIGGER LANGUAGE plpgsql AS $func$
      BEGIN
        NEW.updated_at = CURRENT_TIMESTAMP AT TIME ZONE ''America/Guayaquil'';
        RETURN NEW;
      END;
      $func$', p_schema_name);

    -- Trigger
    EXECUTE format('
      DROP TRIGGER IF EXISTS update_daily_order_counter_updated_at ON %I.daily_order_counter', p_schema_name);

    EXECUTE format('
      CREATE TRIGGER update_daily_order_counter_updated_at
      BEFORE UPDATE ON %I.daily_order_counter
      FOR EACH ROW
      EXECUTE FUNCTION %I.update_updated_at_column()',
      p_schema_name, p_schema_name);

    -- ========================================================================
    -- FUNCION PARA OBTENER EL SIGUIENTE NUMERO DE ORDEN (CON HORA ECUADOR)
    -- ========================================================================
    EXECUTE format('
      CREATE OR REPLACE FUNCTION %I.get_next_order_number()
      RETURNS INTEGER LANGUAGE plpgsql AS $func$
      DECLARE
        v_number INTEGER;
        v_today DATE;
      BEGIN
        v_today := (CURRENT_TIMESTAMP AT TIME ZONE ''America/Guayaquil'')::DATE;
        INSERT INTO %I.daily_order_counter (order_date, last_number)
        VALUES (v_today, 1)
        ON CONFLICT (order_date) 
        DO UPDATE SET last_number = %I.daily_order_counter.last_number + 1
        RETURNING last_number INTO v_number;
        RETURN v_number;
      END;
      $func$',
      p_schema_name, p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── pos_discounts (FK → products, categories, users) ── Descuentos configurables por tipo y condiciones.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.pos_discounts (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name                VARCHAR(100) NOT NULL,
        description         TEXT,
        type                VARCHAR(20) NOT NULL CHECK (type IN (''percentage'', ''fixed'', ''buy_x_get_y'', ''bulk'', ''coupon'')),
        value               NUMERIC(10,2) NOT NULL,
        applies_to          VARCHAR(20) DEFAULT ''order'' CHECK (applies_to IN (''order'', ''product'', ''category'', ''products_list'')),
        product_id          UUID REFERENCES %I.products(id) ON DELETE SET NULL,
        reward_product_id   UUID REFERENCES %I.products(id) ON DELETE SET NULL,
        category_id         INT REFERENCES %I.categories(id) ON DELETE SET NULL,
        min_amount          NUMERIC(12,2) DEFAULT 0,
        max_discount        NUMERIC(12,2),
        min_quantity        INT DEFAULT 1,
        free_quantity       INT NOT NULL DEFAULT 1,
        code                VARCHAR(50) UNIQUE,
        usage_limit         INT,
        used_count          INT DEFAULT 0,
        per_user_limit      INT,
        days_of_week        INT[],
        start_time          TIME,
        end_time            TIME,
        start_date          TIMESTAMP,
        end_date            TIMESTAMP,
        stackable           BOOLEAN DEFAULT FALSE,
        priority            INT DEFAULT 0,
        customer_segment    VARCHAR(20) DEFAULT ''all'' CHECK (customer_segment IN (''all'', ''new'', ''frequent'', ''vip'')),
        is_active           BOOLEAN DEFAULT TRUE,
        created_by          UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);


    -- Indices para pos_discounts
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_type_idx ON %I.pos_discounts (type)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_is_active_idx ON %I.pos_discounts (is_active)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_code_idx ON %I.pos_discounts (code)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_product_id_idx ON %I.pos_discounts (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_category_id_idx ON %I.pos_discounts (category_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_dates_idx ON %I.pos_discounts (start_date, end_date)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_priority_idx ON %I.pos_discounts (priority DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_discounts_days_of_week_idx ON %I.pos_discounts USING GIN (days_of_week)', p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;


    -- ── pos_orders (FK → customers, users, pos_discounts) ── Órdenes de venta con estado, totales y descuentos.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.pos_orders (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_number    VARCHAR(20)     NOT NULL,
        order_type      VARCHAR(20)     NOT NULL DEFAULT ''dine_in'',
        status          %I.order_status NOT NULL DEFAULT ''pending'',
        customer_id     UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_name   VARCHAR(255),
        customer_document_number VARCHAR(20),
        customer_email  VARCHAR(255),
        collaborator_id UUID REFERENCES %I.employees(id) ON DELETE SET NULL,
        mesa_numero     INT,
        subtotal        NUMERIC(12,2)   NOT NULL DEFAULT 0,
        tax_rate        NUMERIC(5,2)    NOT NULL DEFAULT 15,
        tax_amount      NUMERIC(12,2)   NOT NULL DEFAULT 0,
        total           NUMERIC(12,2)   NOT NULL DEFAULT 0,
        discount_id     UUID REFERENCES %I.pos_discounts(id) ON DELETE SET NULL,
        discount_amount NUMERIC(12,2)   DEFAULT 0,
        notes           TEXT,
        created_by      UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        branch_id       INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        session_id      UUID,
        journey_id      UUID,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        printed_at      TIMESTAMP,
        printed         BOOLEAN NOT NULL DEFAULT FALSE,
        print_status    VARCHAR(20) NOT NULL DEFAULT ''pending''
          CONSTRAINT pos_orders_print_status_check CHECK (print_status IN (
            ''pending'', ''claimed'', ''printing'', ''printed'', ''failed'', ''retry_pending'', ''ambiguous''
          )),
        print_consumer_id UUID,
        print_claim_token UUID,
        print_claimed_at TIMESTAMPTZ,
        print_claim_expires_at TIMESTAMPTZ,
        print_printing_at TIMESTAMPTZ,
        print_failed_at TIMESTAMPTZ,
        print_retry_count INTEGER NOT NULL DEFAULT 0
          CONSTRAINT pos_orders_print_retry_count_check CHECK (print_retry_count >= 0),
        print_last_error TEXT,
        print_attempt_id UUID,
        CONSTRAINT pos_orders_print_consistency_check
          CHECK ((print_status = ''printed'') = printed),
        inventory_processed_at TIMESTAMPTZ
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.pos_orders
         ADD COLUMN IF NOT EXISTS customer_document_number VARCHAR(20),
         ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255),
         ADD COLUMN IF NOT EXISTS collaborator_id UUID,
         ADD COLUMN IF NOT EXISTS discount_id UUID,
         ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12,2) DEFAULT 0,
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER,
         ADD COLUMN IF NOT EXISTS session_id UUID,
         ADD COLUMN IF NOT EXISTS journey_id UUID,
         ADD COLUMN IF NOT EXISTS print_status VARCHAR(20) NOT NULL DEFAULT ''pending'',
         ADD COLUMN IF NOT EXISTS print_consumer_id UUID,
         ADD COLUMN IF NOT EXISTS print_claim_token UUID,
         ADD COLUMN IF NOT EXISTS print_claimed_at TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS print_claim_expires_at TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS print_printing_at TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS print_failed_at TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS print_retry_count INTEGER NOT NULL DEFAULT 0,
         ADD COLUMN IF NOT EXISTS print_last_error TEXT,
         ADD COLUMN IF NOT EXISTS print_attempt_id UUID',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'pos_orders_discount_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'pos_orders'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.pos_orders
         ADD CONSTRAINT pos_orders_discount_id_fkey
         FOREIGN KEY (discount_id) REFERENCES %I.pos_discounts(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.pos_orders VALIDATE CONSTRAINT pos_orders_discount_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_pos_orders_number_date_idx ON %I.pos_orders (order_number, date(created_at))',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_status_idx ON %I.pos_orders (status)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_order_type_idx ON %I.pos_orders (order_type)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_created_at_desc_idx ON %I.pos_orders (created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_discount_id_idx ON %I.pos_orders (discount_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_branch_idx ON %I.pos_orders (branch_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_emission_point_idx ON %I.pos_orders (emission_point_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_session_id_idx ON %I.pos_orders (session_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_journey_id_idx ON %I.pos_orders (journey_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_pos_orders_print_claim_token_idx ON %I.pos_orders (print_claim_token) WHERE print_claim_token IS NOT NULL',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_orders_print_recovery_idx ON %I.pos_orders (print_status, print_claim_expires_at, branch_id, emission_point_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.print_consumers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL,
        name VARCHAR(120) NOT NULL,
        branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
        emission_point_ids INTEGER[] NOT NULL DEFAULT ''{}'',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT print_consumers_active_consistency_check
          CHECK ((active = FALSE) = (revoked_at IS NOT NULL))
      )', p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.print_attempts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        consumer_id UUID NOT NULL REFERENCES %I.print_consumers(id) ON DELETE RESTRICT,
        claim_token UUID NOT NULL,
        state VARCHAR(20) NOT NULL,
        attempt_number INTEGER NOT NULL DEFAULT 1,
        claimed_at TIMESTAMPTZ,
        printing_started_at TIMESTAMPTZ,
        confirmed_at TIMESTAMPTZ,
        failed_at TIMESTAMPTZ,
        expires_at TIMESTAMPTZ,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT print_attempts_state_check CHECK (state IN (
          ''claimed'', ''printing'', ''printed'', ''failed'', ''retry_pending'', ''ambiguous''
        )),
        CONSTRAINT print_attempts_attempt_number_check CHECK (attempt_number >= 1),
        CONSTRAINT print_attempts_claim_token_key UNIQUE (claim_token)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.print_resolutions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        original_attempt_id UUID NOT NULL REFERENCES %I.print_attempts(id) ON DELETE RESTRICT,
        resolved_by_user_id UUID NOT NULL,
        decision VARCHAR(20) NOT NULL,
        reason TEXT NOT NULL,
        new_attempt_id UUID REFERENCES %I.print_attempts(id) ON DELETE RESTRICT,
        resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT print_resolutions_decision_check CHECK (decision IN (
          ''confirmed_printed'', ''authorized_reprint''
        ))
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      DO $do$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = ''pos_orders_print_attempt_id_fkey''
             AND conrelid = to_regclass(%L)
        ) THEN
          ALTER TABLE %I.pos_orders
            ADD CONSTRAINT pos_orders_print_attempt_id_fkey
            FOREIGN KEY (print_attempt_id)
            REFERENCES %I.print_attempts(id)
            ON DELETE SET NULL;
        END IF;
      END
      $do$;
    ', p_schema_name || '.pos_orders', p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_print_attempts_active_order_idx ON %I.print_attempts (order_id) WHERE state IN (''claimed'', ''printing'')',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_print_attempts_order_created_idx ON %I.print_attempts (order_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_print_attempts_consumer_idx ON %I.print_attempts (consumer_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_print_consumers_user_active_idx ON %I.print_consumers (user_id, active)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_print_resolutions_order_idx ON %I.print_resolutions (order_id, resolved_at DESC)',
      p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;


    -- ── pos_order_items (FK → pos_orders, products) ── Ítems de la orden con precio congelado al momento de la venta.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.pos_order_items (
        id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id     UUID          NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        product_id   UUID          NOT NULL REFERENCES %I.products(id)   ON DELETE RESTRICT,
        product_name VARCHAR(255)  NOT NULL DEFAULT '''',
        code         VARCHAR(50),
        quantity     INT           NOT NULL DEFAULT 1,
        unit_price   NUMERIC(12,2) NOT NULL DEFAULT 0,
        tax_rate     NUMERIC(10,2) NOT NULL DEFAULT 0,
        iva_amount   NUMERIC(10,2) NOT NULL DEFAULT 0,
        line_total   NUMERIC(12,2) NOT NULL DEFAULT 0,
        notes        TEXT,
        paid         BOOLEAN       DEFAULT FALSE,
        created_at   TIMESTAMP     DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_order_items_order_id_idx ON %I.pos_order_items (order_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_order_items_product_id_idx ON %I.pos_order_items (product_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── pos_payments (FK → pos_orders) ── Pagos asociados a una orden por método y monto.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.pos_payments (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id         UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE RESTRICT,
        payment_method   VARCHAR(50)       NOT NULL DEFAULT ''cash'',
        amount           NUMERIC(12,2)     NOT NULL,
        reference_number VARCHAR(100),
        session_id       UUID,
        status           %I.payment_status NOT NULL DEFAULT ''pending'',
        paid_at          TIMESTAMP,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.pos_payments ADD COLUMN IF NOT EXISTS session_id UUID',
      p_schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_payments_order_id_idx ON %I.pos_payments (order_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_pos_payments_session_id_idx ON %I.pos_payments (session_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    END IF;

    IF ANY_MATCH(v_modules, 'activos_retornables') THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_pos_sales (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        route_id UUID REFERENCES %I.water_distribution_routes(id) ON DELETE SET NULL,
        order_id UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL,
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE RESTRICT,
        created_by UUID,
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT,
        container_id INTEGER REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
        cart JSONB NOT NULL DEFAULT ''[]''::jsonb,
        total NUMERIC(12,2) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT ''paid'',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name,
         p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_water_pos_sales_route_id_uq
       ON %I.water_pos_sales (route_id) WHERE route_id IS NOT NULL',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_pos_sales_customer_idx
       ON %I.water_pos_sales (customer_id, created_at DESC)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.water_container_movements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        sale_id UUID REFERENCES %I.water_pos_sales(id) ON DELETE SET NULL,
        order_id UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL,
        route_id UUID REFERENCES %I.water_distribution_routes(id) ON DELETE SET NULL,
        delivery_id UUID REFERENCES %I.water_distribution_route_deliveries(id) ON DELETE SET NULL,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
        container_id INTEGER NOT NULL REFERENCES %I.water_containers(id) ON DELETE RESTRICT,
        movement_type VARCHAR(30) NOT NULL CHECK (movement_type IN (
          ''refill'', ''new'', ''return'', ''dispatch'', ''sold'',
          ''lost'', ''broken'', ''decommissioned'', ''stock_in''
        )),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        guarantee_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_by UUID,
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        reason VARCHAR(100),
        observation TEXT,
        unit_price NUMERIC(12,2) NOT NULL DEFAULT 0,
        total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name,
         p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_container_movements_customer_idx
       ON %I.water_container_movements (customer_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_movements_route_idx
       ON %I.water_container_movements (route_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_movements_warehouse_idx
       ON %I.water_container_movements (warehouse_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_water_movements_order_idx
       ON %I.water_container_movements (order_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS water_container_movements_delivery_idx
       ON %I.water_container_movements (delivery_id)',
      p_schema_name);
    v_table_count := v_table_count + 2;

    END IF;

    IF ANY_MATCH(v_modules, 'pos') OR ANY_MATCH(v_modules, 'activos_retornables') THEN



    -- ── pos_order_discounts (FK → pos_orders, pos_discounts) ── Historial de descuentos aplicados a cada orden.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.pos_order_discounts (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id            UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        discount_id         UUID REFERENCES %I.pos_discounts(id) ON DELETE SET NULL,
        discount_name       VARCHAR(100),
        discount_type       VARCHAR(20),
        discount_value      NUMERIC(10,2),
        amount              NUMERIC(12,2) NOT NULL,
        original_subtotal   NUMERIC(12,2),
        final_subtotal      NUMERIC(12,2),
        coupon_code         VARCHAR(50),
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_order_discounts_order_id_idx ON %I.pos_order_discounts (order_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_order_discounts_discount_id_idx ON %I.pos_order_discounts (discount_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_pos_order_discounts_created_at_idx ON %I.pos_order_discounts (created_at DESC)', p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;

    IF ANY_MATCH(v_modules, 'pos') THEN

    -- ── coupons (FK → pos_discounts, users) ── Cupones específicos con código único y límite de usos.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.coupons (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code                VARCHAR(50) UNIQUE NOT NULL,
        discount_id         UUID NOT NULL REFERENCES %I.pos_discounts(id) ON DELETE CASCADE,
        is_single_use       BOOLEAN DEFAULT TRUE,
        max_uses            INT,
        used_count          INT DEFAULT 0,
        expires_at          TIMESTAMP,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        created_by          UUID REFERENCES %I.users(id) ON DELETE SET NULL
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_coupons_code_idx ON %I.coupons (code)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_coupons_discount_id_idx ON %I.coupons (discount_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_coupons_expires_at_idx ON %I.coupons (expires_at)', p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;

    END IF;

    -- ── cash_register_journals (C1/C1-R/C2) ── Jornada/consolidación y roster congelado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_register_journals (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
        journey_date DATE NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT ''pending''
          CHECK (status IN (''pending'', ''running'', ''completed'', ''failed'')),
        roster JSONB NOT NULL DEFAULT ''[]''::jsonb,
        snapshot JSONB,
        idempotency_key VARCHAR(100),
        started_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        failed_at TIMESTAMPTZ,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (branch_id, journey_date)
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_cash_register_journals_idempotency_uq
       ON %I.cash_register_journals (idempotency_key)
       WHERE idempotency_key IS NOT NULL',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── cash_register_openings (sin FK) ── Apertura de caja con conteo de monedas y billetes.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_register_openings (
        id             SERIAL PRIMARY KEY,
        user_id        UUID          NOT NULL,
        date           DATE          NOT NULL,
        journey_id     UUID REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL,
        moneda_001     INT           NOT NULL DEFAULT 0,
        moneda_005     INT           NOT NULL DEFAULT 0,
        moneda_010     INT           NOT NULL DEFAULT 0,
        moneda_025     INT           NOT NULL DEFAULT 0,
        moneda_050     INT           NOT NULL DEFAULT 0,
        moneda_100     INT           NOT NULL DEFAULT 0,
        billete_1      INT           NOT NULL DEFAULT 0,
        billete_5      INT           NOT NULL DEFAULT 0,
        billete_10     INT           NOT NULL DEFAULT 0,
        billete_20     INT           NOT NULL DEFAULT 0,
        billete_50     INT           NOT NULL DEFAULT 0,
        billete_100    INT           NOT NULL DEFAULT 0,
        total_efectivo NUMERIC(14,2) NOT NULL DEFAULT 0,
        monto_banca    NUMERIC(14,2) NOT NULL DEFAULT 0,
        total_inicial  NUMERIC(14,2) NOT NULL DEFAULT 0,
        observaciones  TEXT,
        created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        branch_id      INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        CONSTRAINT uq_opening_date_user UNIQUE (date, user_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_cash_register_openings_date_idx ON %I.cash_register_openings (date DESC)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    -- ── cash_register_sessions (FK → branches, emission_points) ──
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_register_sessions (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        journey_id        UUID REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL,
        branch_id         INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE CASCADE,
        emission_point_id INTEGER NOT NULL REFERENCES %I.emission_points(id) ON DELETE RESTRICT,
        opened_by         UUID NOT NULL,
        status            VARCHAR(20) NOT NULL DEFAULT ''open''
                            CHECK (status IN (''open'', ''closed'')),
        opening_amount    NUMERIC(14,2) NOT NULL DEFAULT 0,
        opening_note      TEXT,
        opened_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        closed_at         TIMESTAMPTZ,
        closing_amount    NUMERIC(14,2),
        closing_note      TEXT
      )',
      p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_cash_register_sessions_open_user_idx
       ON %I.cash_register_sessions (branch_id, opened_by, opened_at DESC)
       WHERE status = ''open''',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_cash_register_sessions_open_emission_uq
       ON %I.cash_register_sessions (emission_point_id)
       WHERE status = ''open''',
      p_schema_name, p_schema_name);
    EXECUTE format($ddl$
      DO $fk$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'pos_orders_session_id_fkey'
            AND conrelid = to_regclass('%I.pos_orders')
        ) THEN
          ALTER TABLE %I.pos_orders
            ADD CONSTRAINT pos_orders_session_id_fkey
            FOREIGN KEY (session_id) REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'pos_orders_journey_id_fkey'
            AND conrelid = to_regclass('%I.pos_orders')
        ) THEN
          ALTER TABLE %I.pos_orders
            ADD CONSTRAINT pos_orders_journey_id_fkey
            FOREIGN KEY (journey_id) REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL;
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'pos_payments_session_id_fkey'
            AND conrelid = to_regclass('%I.pos_payments')
        ) THEN
          ALTER TABLE %I.pos_payments
            ADD CONSTRAINT pos_payments_session_id_fkey
            FOREIGN KEY (session_id) REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL;
        END IF;
      END
      $fk$;
    $ddl$, p_schema_name, p_schema_name, p_schema_name,
       p_schema_name, p_schema_name, p_schema_name,
       p_schema_name, p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── cash_register_closing (sin FK) ── Cierre de caja con diferencias por método de pago.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_register_closing (
        id               SERIAL PRIMARY KEY,
        closing_user_id  UUID          NOT NULL,
        closing_user_id_legacy TEXT,
        closing_date     DATE          NOT NULL,
        closing_time     TIME          NOT NULL DEFAULT CURRENT_TIME,
        journey_id       UUID          REFERENCES %I.cash_register_journals(id) ON DELETE SET NULL,
        branch_id        INTEGER       REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER      REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        cash_counted     NUMERIC(14,2) NOT NULL,
        cash_system      NUMERIC(14,2) NOT NULL,
        diff_cash        NUMERIC(14,2) NOT NULL,
        transfer_counted NUMERIC(14,2) NOT NULL,
        transfer_system  NUMERIC(14,2) NOT NULL,
        diff_transfer    NUMERIC(14,2) NOT NULL,
        card_counted     NUMERIC(14,2) NOT NULL,
        card_system      NUMERIC(14,2) NOT NULL,
        diff_card        NUMERIC(14,2) NOT NULL,
        orders_counted   INT           NOT NULL,
        orders_system    INT           NOT NULL,
        diff_orders      INT           NOT NULL,
        extras           JSONB,
        expenses_total   NUMERIC(14,2) NOT NULL,
        total_counted    NUMERIC(14,2) NOT NULL,
        total_system     NUMERIC(14,2) NOT NULL,
        diff_total       NUMERIC(14,2) NOT NULL,
        net_system       NUMERIC(14,2) NOT NULL,
        net_counted      NUMERIC(14,2) NOT NULL,
        diff_net         NUMERIC(14,2) NOT NULL,
        remarks          TEXT,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_cash_register_closing_closing_date_idx ON %I.cash_register_closing (closing_date)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_cash_register_closing_created_at_desc_idx ON %I.cash_register_closing (created_at DESC)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── cash_register_journal_participants ── Roster congelado de cajas participantes.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_register_journal_participants (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        journal_id UUID NOT NULL REFERENCES %I.cash_register_journals(id) ON DELETE CASCADE,
        closing_id INTEGER REFERENCES %I.cash_register_closing(id) ON DELETE SET NULL,
        session_id UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE RESTRICT,
        opened_by UUID,
        status VARCHAR(20) NOT NULL DEFAULT ''pending''
          CHECK (status IN (''pending'', ''closed'', ''failed'', ''excluded'')),
        closing_snapshot JSONB,
        completed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (journal_id, emission_point_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_cash_register_journal_participants_journal_idx
       ON %I.cash_register_journal_participants (journal_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_cash_register_journal_participants_status_idx
       ON %I.cash_register_journal_participants (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── incomes_extras (sin FK) ── Ingresos extras (no ventas) que afectan el cuadre de caja.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.incomes_extras (
        id             SERIAL PRIMARY KEY,
        date           DATE           NOT NULL,
        amount         NUMERIC(10,2)  NOT NULL,
        payment_method VARCHAR(20)    NOT NULL DEFAULT ''cash'',
        description    TEXT,
        user_id        VARCHAR(100),
        user_name      VARCHAR(200),
        cash_session_id UUID,
        branch_id      INTEGER,
        emission_point_id INTEGER,
        created_at     TIMESTAMPTZ    DEFAULT NOW()
      )', p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.incomes_extras
         ADD COLUMN IF NOT EXISTS cash_session_id UUID,
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER',
      p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_incomes_extras_date_idx ON %I.incomes_extras (date DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_incomes_extras_cash_session_id_idx ON %I.incomes_extras (cash_session_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    IF ANY_MATCH(v_modules, 'pos') THEN

    -- ── order_collaborators (FK → pos_orders, employees) ── Asocia la venta con el colaborador (empleado) que la realizó.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.order_collaborators (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id          UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        collaborator_id   UUID NOT NULL REFERENCES %I.employees(id)  ON DELETE RESTRICT,
        created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uq_order_collaborator UNIQUE (order_id, collaborator_id)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_order_collaborators_order_id_idx ON %I.order_collaborators (order_id)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_order_collaborators_collaborator_id_idx ON %I.order_collaborators (collaborator_id)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_order_collaborators_created_at_idx ON %I.order_collaborators (created_at DESC)',
      p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;

    END IF;

  END IF;
  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO INVENTORY
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'inventory') THEN


    -- ── inventory_physical (FK → public.users, tenant.users) ── Cabecera de inventario físico con estado y conteo de productos.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.inventory_physical (
        id                  SERIAL PRIMARY KEY,
        name                VARCHAR(150),
        status              VARCHAR(20) NOT NULL DEFAULT ''open'',
        started_date        DATE        NOT NULL DEFAULT CURRENT_DATE,
        started_time        TIME        NOT NULL DEFAULT CURRENT_TIME,
        closed_date         DATE,
        closed_time         TIME,
        total_items         INT DEFAULT 0,
        counted_items       INT DEFAULT 0,
        pending_items       INT DEFAULT 0,
        notes               TEXT,
        created_by_global   UUID        REFERENCES public.users(id) ON DELETE SET NULL,
        created_by_tenant   UUID        REFERENCES %I.users(id) ON DELETE SET NULL,
        closed_by_global    UUID        REFERENCES public.users(id) ON DELETE SET NULL,
        closed_by_tenant    UUID        REFERENCES %I.users(id) ON DELETE SET NULL,
        branch_id           INTEGER     REFERENCES %I.branches(id) ON DELETE SET NULL,
        warehouse_id        INTEGER     REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.inventory_physical
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
         ADD COLUMN IF NOT EXISTS created_by_global UUID,
         ADD COLUMN IF NOT EXISTS created_by_tenant UUID,
         ADD COLUMN IF NOT EXISTS closed_by_global UUID,
         ADD COLUMN IF NOT EXISTS closed_by_tenant UUID,
         ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_created_by_global_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_created_by_global_fkey
         FOREIGN KEY (created_by_global) REFERENCES public.users(id) ON DELETE SET NULL NOT VALID',
        p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_created_by_global_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_created_by_tenant_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_created_by_tenant_fkey
         FOREIGN KEY (created_by_tenant) REFERENCES %I.users(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_created_by_tenant_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_closed_by_global_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_closed_by_global_fkey
         FOREIGN KEY (closed_by_global) REFERENCES public.users(id) ON DELETE SET NULL NOT VALID',
        p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_closed_by_global_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_closed_by_tenant_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_closed_by_tenant_fkey
         FOREIGN KEY (closed_by_tenant) REFERENCES %I.users(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_closed_by_tenant_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_branch_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_branch_id_fkey
         FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_branch_id_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_physical_warehouse_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_physical'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical
         ADD CONSTRAINT inventory_physical_warehouse_id_fkey
         FOREIGN KEY (warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_physical VALIDATE CONSTRAINT inventory_physical_warehouse_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_status_idx ON %I.inventory_physical (status)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_created_at_desc_idx ON %I.inventory_physical (created_at DESC)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_created_by_global_idx ON %I.inventory_physical (created_by_global)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_created_by_tenant_idx ON %I.inventory_physical (created_by_tenant)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS inventory_physical_warehouse_idx ON %I.inventory_physical (warehouse_id) WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS inventory_physical_guard_warehouse ON %I.inventory_physical',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER inventory_physical_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.inventory_physical
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_closed_by_global_idx ON %I.inventory_physical (closed_by_global)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_closed_by_tenant_idx ON %I.inventory_physical (closed_by_tenant)',
      p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;



    -- ── inventory_physical_categories (FK → inventory_physical, categories) ── Relación entre inventario y categorías incluidas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.inventory_physical_categories (
        id           SERIAL PRIMARY KEY,
        inventory_id INT NOT NULL REFERENCES %I.inventory_physical(id) ON DELETE CASCADE,
        category_id  INT NOT NULL REFERENCES %I.categories(id) ON DELETE CASCADE
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_categories_inventory_idx ON %I.inventory_physical_categories (inventory_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── inventory_physical_items (FK → inventory_physical, products) ── Ítems del inventario con stock sistema y contado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.inventory_physical_items (
        id            SERIAL PRIMARY KEY,
        inventory_id  INT  NOT NULL REFERENCES %I.inventory_physical(id) ON DELETE CASCADE,
        product_id    UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        product_name  VARCHAR(255) NOT NULL,
        system_stock  NUMERIC(14,3) NOT NULL,
        counted_stock NUMERIC(14,3),
        difference    NUMERIC(14,3),
        status        VARCHAR(20) NOT NULL DEFAULT ''pending'',
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_items_inventory_idx ON %I.inventory_physical_items (inventory_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_inventory_physical_items_product_idx ON %I.inventory_physical_items (product_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── inventory_movements (FK → products) ── Movimientos de inventario con control de aplicación.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.inventory_movements (
        id           SERIAL PRIMARY KEY,
        product_id   UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        type         VARCHAR(20) NOT NULL,
        quantity     NUMERIC(14,3) NOT NULL,
        unit_cost    NUMERIC(14,4),
        notes        TEXT,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        applied      BOOLEAN DEFAULT false,
        updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        reference_id TEXT,
        reference_type TEXT,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.inventory_movements
         ADD COLUMN IF NOT EXISTS applied BOOLEAN DEFAULT FALSE,
         ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         ADD COLUMN IF NOT EXISTS reference_type TEXT,
         ADD COLUMN IF NOT EXISTS warehouse_id INTEGER',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'inventory_movements_warehouse_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'inventory_movements'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.inventory_movements
         ADD CONSTRAINT inventory_movements_warehouse_id_fkey
         FOREIGN KEY (warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.inventory_movements VALIDATE CONSTRAINT inventory_movements_warehouse_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_product_idx ON %I.inventory_movements (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_type_idx ON %I.inventory_movements (type)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_applied_idx ON %I.inventory_movements (applied)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_type_applied_idx ON %I.inventory_movements (type, applied)', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS inventory_movements_warehouse_idx ON %I.inventory_movements (warehouse_id) WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS inventory_movements_guard_warehouse ON %I.inventory_movements',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER inventory_movements_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.inventory_movements
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── product_stock (FK → products, warehouses, branches) ── Fuente de verdad por ubicación.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.product_stock (
        id BIGSERIAL PRIMARY KEY,
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT product_stock_location_check
          CHECK (NUM_NONNULLS(branch_id, warehouse_id) <= 1),
        CONSTRAINT product_stock_branch_product_uq UNIQUE (branch_id, product_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS product_stock_warehouse_product_uq
       ON %I.product_stock (warehouse_id, product_id)
       WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS product_stock_product_idx
       ON %I.product_stock (product_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS product_stock_warehouse_idx
       ON %I.product_stock (warehouse_id)
       WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS product_stock_guard_warehouse ON %I.product_stock',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER product_stock_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.product_stock
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── recipes (FK → products) ── Recetas vinculadas a un producto (única por producto).
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.recipes (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        product_id  UUID NOT NULL UNIQUE,
        description TEXT,
        yield_qty   NUMERIC(12,3) DEFAULT 1,
        yield_unit  VARCHAR(50)   DEFAULT ''unidad'',
        total_cost  NUMERIC(14,4) DEFAULT 0,
        is_active   BOOLEAN       DEFAULT true,
        created_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT recipes_product_fk 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE CASCADE
      )', p_schema_name, p_schema_name);



    -- ── raw_materials (FK → recipes) ── Materias primas (ingredientes) con stock y costo.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_materials (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code          VARCHAR(50) NOT NULL UNIQUE,
        name          VARCHAR(255) NOT NULL,
        description   TEXT,
        unit          VARCHAR(30) NOT NULL,
        stock         NUMERIC(14,3) NOT NULL DEFAULT 0,
        min_stock     NUMERIC(12,3) NOT NULL DEFAULT 0,
        unit_cost     NUMERIC(14,4) NOT NULL DEFAULT 0,
        barcode       VARCHAR(100),
        sku           VARCHAR(100),
        is_active     BOOLEAN DEFAULT true,
        is_composite  BOOLEAN DEFAULT false,
        recipe_id     UUID,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT raw_materials_recipe_fk 
          FOREIGN KEY (recipe_id) 
          REFERENCES %I.recipes(id) ON DELETE SET NULL
      )', p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_recipe_idx ON %I.raw_materials (recipe_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_composite_idx ON %I.raw_materials (is_composite)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_code_idx ON %I.raw_materials (code)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── recipe_ingredients (FK → recipes, raw_materials) ── Ingredientes de receta (materias primas).
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.recipe_ingredients (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        recipe_id         UUID NOT NULL,
        raw_material_id   UUID NOT NULL,
        quantity          NUMERIC(12,3) NOT NULL,
        unit              VARCHAR(30),
        unit_cost         NUMERIC(14,4),
        total_cost        NUMERIC(14,4),
        conversion_factor NUMERIC(12,3) DEFAULT 1,
        created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT recipe_fk
          FOREIGN KEY (recipe_id)
          REFERENCES %I.recipes(id) ON DELETE CASCADE,
        CONSTRAINT raw_material_fk
          FOREIGN KEY (raw_material_id)
          REFERENCES %I.raw_materials(id) ON DELETE RESTRICT
      )', p_schema_name, p_schema_name, p_schema_name);


    -- ── raw_material_movements (FK → raw_materials) ── Movimientos de stock de materias primas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_movements (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        raw_material_id UUID NOT NULL,
        movement_type   VARCHAR(20) NOT NULL,
        quantity        NUMERIC(12,3) NOT NULL,
        previous_stock  NUMERIC(12,3),
        current_stock   NUMERIC(12,3),
        reference_type  VARCHAR(30),
        reference_id    UUID,
        notes           TEXT,
        created_by      UUID,
        warehouse_id    INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        unit_cost       NUMERIC(14,4),
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT raw_material_movements_fk
          FOREIGN KEY (raw_material_id)
          REFERENCES %I.raw_materials(id) ON DELETE CASCADE
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.raw_material_movements ADD COLUMN IF NOT EXISTS warehouse_id INTEGER',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'raw_material_movements_warehouse_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'raw_material_movements'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.raw_material_movements
         ADD CONSTRAINT raw_material_movements_warehouse_id_fkey
         FOREIGN KEY (warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.raw_material_movements VALIDATE CONSTRAINT raw_material_movements_warehouse_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_movements_material_idx ON %I.raw_material_movements (raw_material_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_movements_type_idx ON %I.raw_material_movements (movement_type)', p_schema_name, p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS raw_material_movements_guard_warehouse ON %I.raw_material_movements',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER raw_material_movements_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_movements
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── raw_material_stock (FK → raw_materials, warehouses) ── Stock de materia prima por ubicación.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_stock (
        id BIGSERIAL PRIMARY KEY,
        raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
        average_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (raw_material_id, warehouse_id)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_fifo_lots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        remaining_quantity NUMERIC(14,3) NOT NULL CHECK (remaining_quantity >= 0 AND remaining_quantity <= quantity),
        unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
        purchase_date DATE NOT NULL,
        source_reference TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS raw_material_stock_warehouse_idx
       ON %I.raw_material_stock (warehouse_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS raw_material_fifo_lots_fifo_idx
       ON %I.raw_material_fifo_lots (raw_material_id, warehouse_id, purchase_date, created_at, id)',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS raw_material_stock_guard_warehouse ON %I.raw_material_stock',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER raw_material_stock_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_stock
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── stock_transfers (FK → branches, warehouses) ── Transferencias entre ubicaciones.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.stock_transfers (
        id UUID PRIMARY KEY,
        transfer_number VARCHAR(80) NOT NULL UNIQUE,
        from_branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
        to_branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
        from_warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        to_warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        status VARCHAR(20) NOT NULL DEFAULT ''completed''
          CHECK (status IN (''pending'', ''in_transit'', ''completed'', ''cancelled'')),
        notes TEXT,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ,
        CONSTRAINT stock_transfers_warehouse_pair_check
          CHECK (
            (from_warehouse_id IS NULL AND to_warehouse_id IS NULL)
            OR (
              from_warehouse_id IS NOT NULL
              AND to_warehouse_id IS NOT NULL
              AND from_warehouse_id <> to_warehouse_id
            )
          )
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.stock_transfer_items (
        id BIGSERIAL PRIMARY KEY,
        transfer_id UUID NOT NULL REFERENCES %I.stock_transfers(id) ON DELETE RESTRICT,
        product_id UUID REFERENCES %I.products(id) ON DELETE RESTRICT,
        raw_material_id UUID REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT stock_transfer_items_exactly_one_item_check
          CHECK (NUM_NONNULLS(product_id, raw_material_id) = 1)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS stock_transfer_items_product_uq
       ON %I.stock_transfer_items (transfer_id, product_id)
       WHERE product_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS stock_transfer_items_raw_material_uq
       ON %I.stock_transfer_items (transfer_id, raw_material_id)
       WHERE raw_material_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS stock_transfers_from_warehouse_idx
       ON %I.stock_transfers (from_warehouse_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS stock_transfers_to_warehouse_idx
       ON %I.stock_transfers (to_warehouse_id)',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS stock_transfers_guard_warehouses ON %I.stock_transfers',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER stock_transfers_guard_warehouses
      BEFORE INSERT OR UPDATE OF from_warehouse_id, to_warehouse_id ON %I.stock_transfers
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_transfer_warehouses()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 2;


    -- ── production_batches / production_batch_items ── Producción y trazabilidad de insumos.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.production_batches (
        id UUID PRIMARY KEY,
        batch_number VARCHAR(50) NOT NULL UNIQUE,
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE RESTRICT,
        recipe_id UUID NOT NULL REFERENCES %I.recipes(id) ON DELETE RESTRICT,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
        total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
        status VARCHAR(20) NOT NULL DEFAULT ''completed'' CHECK (status = ''completed''),
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.production_batch_items (
        id BIGSERIAL PRIMARY KEY,
        production_batch_id UUID NOT NULL REFERENCES %I.production_batches(id) ON DELETE CASCADE,
        raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        source_recipe_id UUID REFERENCES %I.recipes(id) ON DELETE SET NULL,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
        total_cost NUMERIC(14,4) NOT NULL CHECK (total_cost >= 0),
        UNIQUE (production_batch_id, raw_material_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS production_batches_product_idx
       ON %I.production_batches (product_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS production_batches_warehouse_idx
       ON %I.production_batches (warehouse_id)',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS production_batches_guard_warehouse ON %I.production_batches',
      p_schema_name);
    EXECUTE format('
      CREATE TRIGGER production_batches_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.production_batches
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 2;

  END IF;

  -- Compras y Agua reutilizan solo la base de stock/FIFO que necesitan;
  -- esto no habilita el resto del módulo Inventory.
  IF NOT ANY_MATCH(v_modules, 'inventory') AND
     (ANY_MATCH(v_modules, 'activos_retornables') OR ANY_MATCH(v_modules, 'purchases')) THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.inventory_movements (
        id SERIAL PRIMARY KEY,
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        type VARCHAR(20) NOT NULL,
        quantity NUMERIC(14,3) NOT NULL,
        unit_cost NUMERIC(14,4),
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        applied BOOLEAN DEFAULT FALSE,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        reference_id TEXT,
        reference_type TEXT,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_product_idx ON %I.inventory_movements (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_type_idx ON %I.inventory_movements (type)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_applied_idx ON %I.inventory_movements (applied)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_inventory_movements_type_applied_idx ON %I.inventory_movements (type, applied)', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS inventory_movements_warehouse_idx
       ON %I.inventory_movements (warehouse_id) WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS inventory_movements_guard_warehouse ON %I.inventory_movements',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER inventory_movements_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.inventory_movements
      FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.product_stock (
        id BIGSERIAL PRIMARY KEY,
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT product_stock_location_check
          CHECK (NUM_NONNULLS(branch_id, warehouse_id) <= 1),
        CONSTRAINT product_stock_branch_product_uq UNIQUE (branch_id, product_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS product_stock_warehouse_product_uq
       ON %I.product_stock (warehouse_id, product_id) WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS product_stock_product_idx ON %I.product_stock (product_id)', p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS product_stock_warehouse_idx
       ON %I.product_stock (warehouse_id) WHERE warehouse_id IS NOT NULL',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS product_stock_guard_warehouse ON %I.product_stock',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER product_stock_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.product_stock
      FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
  END IF;

  IF NOT ANY_MATCH(v_modules, 'inventory') AND ANY_MATCH(v_modules, 'purchases') THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.recipes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        product_id UUID NOT NULL UNIQUE,
        description TEXT,
        yield_qty NUMERIC(12,3) DEFAULT 1,
        yield_unit VARCHAR(50) DEFAULT ''unidad'',
        total_cost NUMERIC(14,4) DEFAULT 0,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT recipes_product_fk
          FOREIGN KEY (product_id) REFERENCES %I.products(id) ON DELETE CASCADE
      )', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_materials (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        code VARCHAR(50) NOT NULL UNIQUE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        unit VARCHAR(30) NOT NULL,
        stock NUMERIC(14,3) NOT NULL DEFAULT 0,
        min_stock NUMERIC(12,3) NOT NULL DEFAULT 0,
        unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0,
        barcode VARCHAR(100),
        sku VARCHAR(100),
        is_active BOOLEAN DEFAULT TRUE,
        is_composite BOOLEAN DEFAULT FALSE,
        recipe_id UUID,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT raw_materials_recipe_fk
          FOREIGN KEY (recipe_id) REFERENCES %I.recipes(id) ON DELETE SET NULL
      )', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.recipe_ingredients (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        recipe_id UUID NOT NULL,
        raw_material_id UUID NOT NULL,
        quantity NUMERIC(12,3) NOT NULL,
        unit VARCHAR(30),
        unit_cost NUMERIC(14,4),
        total_cost NUMERIC(14,4),
        conversion_factor NUMERIC(12,3) DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT recipe_fk FOREIGN KEY (recipe_id)
          REFERENCES %I.recipes(id) ON DELETE CASCADE,
        CONSTRAINT raw_material_fk FOREIGN KEY (raw_material_id)
          REFERENCES %I.raw_materials(id) ON DELETE RESTRICT
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_recipe_idx ON %I.raw_materials (recipe_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_composite_idx ON %I.raw_materials (is_composite)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_materials_code_idx ON %I.raw_materials (code)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_recipe_ingredients_recipe_idx ON %I.recipe_ingredients (recipe_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_recipe_ingredients_material_idx ON %I.recipe_ingredients (raw_material_id)', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_movements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        raw_material_id UUID NOT NULL,
        movement_type VARCHAR(20) NOT NULL,
        quantity NUMERIC(12,3) NOT NULL,
        previous_stock NUMERIC(12,3),
        current_stock NUMERIC(12,3),
        reference_type VARCHAR(30),
        reference_id UUID,
        notes TEXT,
        created_by UUID,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        unit_cost NUMERIC(14,4),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT raw_material_movements_fk
          FOREIGN KEY (raw_material_id) REFERENCES %I.raw_materials(id) ON DELETE CASCADE
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_movements_material_idx ON %I.raw_material_movements (raw_material_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_movements_type_idx ON %I.raw_material_movements (movement_type)', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_stock (
        id BIGSERIAL PRIMARY KEY,
        raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
        average_unit_cost NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (average_unit_cost >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (raw_material_id, warehouse_id)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_fifo_lots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        raw_material_id UUID NOT NULL REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        warehouse_id INTEGER NOT NULL REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        remaining_quantity NUMERIC(14,3) NOT NULL CHECK (remaining_quantity >= 0 AND remaining_quantity <= quantity),
        unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
        purchase_date DATE NOT NULL,
        source_reference TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS raw_material_movements_guard_warehouse ON %I.raw_material_movements',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER raw_material_movements_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_movements
      FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS raw_material_stock_warehouse_idx ON %I.raw_material_stock (warehouse_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS raw_material_fifo_lots_fifo_idx
       ON %I.raw_material_fifo_lots (raw_material_id, warehouse_id, purchase_date, created_at, id)',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS raw_material_stock_guard_warehouse ON %I.raw_material_stock',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER raw_material_stock_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.raw_material_stock
      FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- CARTERA COMÚN (POS / ACCOUNTING)
  -- ═══════════════════════════════════════════════════════════════════════════════
  IF ANY_MATCH(v_modules, 'pos') OR ANY_MATCH(v_modules, 'accounting') OR
     ANY_MATCH(v_modules, 'activos_retornables') THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.accounts_receivable (
        id SERIAL PRIMARY KEY,
        order_number VARCHAR(50),
        invoice_number VARCHAR(50),
        customer_id UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_name VARCHAR(255),
        amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        balance NUMERIC(12,2) NOT NULL DEFAULT 0,
        issue_date DATE DEFAULT CURRENT_DATE,
        due_date DATE,
        status VARCHAR(20) NOT NULL DEFAULT ''pending'',
        description TEXT,
        notes TEXT,
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        session_id UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL,
        source_type VARCHAR(40),
        source_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT accounts_receivable_amount_check CHECK (amount >= 0),
        CONSTRAINT accounts_receivable_paid_amount_check CHECK (paid_amount >= 0),
        CONSTRAINT accounts_receivable_balance_check CHECK (balance >= 0)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.accounts_receivable
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER,
         ADD COLUMN IF NOT EXISTS session_id UUID,
         ADD COLUMN IF NOT EXISTS source_type VARCHAR(40),
         ADD COLUMN IF NOT EXISTS source_id UUID',
      p_schema_name
    );
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_accounts_receivable_source_idx
       ON %I.accounts_receivable (source_type, source_id)
       WHERE source_type IS NOT NULL AND source_id IS NOT NULL',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_accounts_receivable_status_idx
       ON %I.accounts_receivable (status)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_accounts_receivable_customer_id_idx
       ON %I.accounts_receivable (customer_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_accounts_receivable_due_date_idx
       ON %I.accounts_receivable (due_date)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_accounts_receivable_session_id_idx
       ON %I.accounts_receivable (session_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.receivable_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receivable_id INTEGER NOT NULL REFERENCES %I.accounts_receivable(id) ON DELETE CASCADE,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        payment_method VARCHAR(50) NOT NULL DEFAULT ''efectivo'',
        reference_number VARCHAR(100),
        user_id UUID,
        notes TEXT,
        session_id UUID REFERENCES %I.cash_register_sessions(id) ON DELETE SET NULL,
        paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.receivable_payments ADD COLUMN IF NOT EXISTS session_id UUID',
      p_schema_name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS receivable_payments_receivable_id_idx
       ON %I.receivable_payments (receivable_id)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS receivable_payments_paid_at_idx
       ON %I.receivable_payments (paid_at DESC)',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_receivable_payments_session_id_idx
       ON %I.receivable_payments (session_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 2;
  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO SUPPLIERS
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'suppliers') THEN

    -- ── suppliers (sin FK) ── Proveedores del negocio con datos de contacto y RUC.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.suppliers (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name       VARCHAR(255) NOT NULL,
        tax_id     VARCHAR(50),
        contact    VARCHAR(255),
        phone      VARCHAR(20),
        email      VARCHAR(255),
        address    TEXT,
        is_active  BOOLEAN   DEFAULT true,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO PURCHASES
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'purchases') THEN

    -- ── purchase_orders (sin FK) ── Órdenes de compra (comerciales o manufacturadas) con estado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_orders (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_number        VARCHAR(50) UNIQUE NOT NULL,
        order_type          VARCHAR(20) NOT NULL DEFAULT ''COMMERCIAL'',
        status              VARCHAR(20) DEFAULT ''draft'',
        order_date          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expected_at         TIMESTAMP,
        received_at         TIMESTAMP,
        notes               TEXT,
        created_by          UUID,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_orders_order_type_check 
          CHECK (order_type IN (''COMMERCIAL'', ''MANUFACTURED'')),
          
        CONSTRAINT purchase_orders_status_check 
          CHECK (status IN (''draft'', ''pending'', ''approved'', ''received'', ''cancelled''))
      )', p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.purchase_orders
         ADD COLUMN IF NOT EXISTS order_type VARCHAR(20) NOT NULL DEFAULT ''COMMERCIAL'',
         ADD COLUMN IF NOT EXISTS order_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
         ADD COLUMN IF NOT EXISTS created_by UUID',
      p_schema_name
    );
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_orders_status_idx ON %I.purchase_orders (status)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_orders_order_date_idx ON %I.purchase_orders (order_date DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_orders_created_at_idx ON %I.purchase_orders (created_at DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_orders_order_type_idx ON %I.purchase_orders (order_type)', p_schema_name, p_schema_name);



    -- ── purchase_order_items_comm (FK → purchase_orders, products) ── Ítems de órdenes comerciales.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_order_items_comm (
        id                  UUID DEFAULT gen_random_uuid(),
        purchase_order_id   UUID NOT NULL,
        product_id          UUID NOT NULL,
        quantity            INTEGER NOT NULL DEFAULT 1,
        received_qty        INTEGER DEFAULT 0,
        notes               TEXT,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_order_items_comm_pkey PRIMARY KEY (id),
        
        CONSTRAINT purchase_order_items_comm_purchase_order_id_fkey 
          FOREIGN KEY (purchase_order_id) 
          REFERENCES %I.purchase_orders(id) ON DELETE CASCADE,
          
        CONSTRAINT purchase_order_items_comm_product_id_fkey 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_order_items_comm_quantity_check 
          CHECK (quantity > 0)
      )', 
      p_schema_name,  -- purchase_order_items_comm
      p_schema_name,  -- purchase_orders (FK)
      p_schema_name   -- products (FK)
    );

    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_comm_order_id_idx ON %I.purchase_order_items_comm (purchase_order_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_comm_product_id_idx ON %I.purchase_order_items_comm (product_id)', p_schema_name, p_schema_name);



    -- ── purchase_order_items_man (FK → purchase_orders, products, recipes, raw_materials) ── Ítems de órdenes manufacturadas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_order_items_man (
        id                      UUID DEFAULT gen_random_uuid(),
        purchase_order_id       UUID NOT NULL,
        product_id              UUID NOT NULL,
        recipe_id               UUID NOT NULL,
        raw_material_id         UUID NOT NULL,
        quantity                NUMERIC(12, 3) NOT NULL DEFAULT 0,
        required_quantity       NUMERIC(12, 3) NOT NULL DEFAULT 0,
        received_qty            NUMERIC(12, 3) DEFAULT 0,
        notes                   TEXT,
        created_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_order_items_man_pkey PRIMARY KEY (id),
        
        CONSTRAINT purchase_order_items_man_purchase_order_id_fkey 
          FOREIGN KEY (purchase_order_id) 
          REFERENCES %I.purchase_orders(id) ON DELETE CASCADE,
          
        CONSTRAINT purchase_order_items_man_product_id_fkey 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_order_items_man_recipe_id_fkey 
          FOREIGN KEY (recipe_id) 
          REFERENCES %I.recipes(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_order_items_man_raw_material_id_fkey 
          FOREIGN KEY (raw_material_id) 
          REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_order_items_man_quantity_check 
          CHECK (quantity >= 0)
      )', 
      p_schema_name,  -- purchase_order_items_man
      p_schema_name,  -- purchase_orders (FK)
      p_schema_name,  -- products (FK)
      p_schema_name,  -- recipes (FK)
      p_schema_name   -- raw_materials (FK)
    );

    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_man_order_id_idx ON %I.purchase_order_items_man (purchase_order_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_man_product_id_idx ON %I.purchase_order_items_man (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_man_recipe_id_idx ON %I.purchase_order_items_man (recipe_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_items_man_raw_material_id_idx ON %I.purchase_order_items_man (raw_material_id)', p_schema_name, p_schema_name);
        

    -- ── purchase_order_item_suppliers (FK → item_comm, item_man, suppliers) ── Asignación de proveedores a cada ítem.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_order_item_suppliers (
        id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        purchase_order_item_id  UUID,
        supplier_id             UUID NOT NULL,
        item_comm_id            UUID,
        item_man_id             UUID,
        quantity                NUMERIC(12,3) NOT NULL,
        unit_cost               NUMERIC(12,2) NOT NULL,
        line_total              NUMERIC(12,2) NOT NULL,
        received_qty            NUMERIC(12,3) DEFAULT 0,
        notes                   TEXT,
        created_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_order_item_suppliers_item_comm_id_fkey 
          FOREIGN KEY (item_comm_id) 
          REFERENCES %I.purchase_order_items_comm(id) ON DELETE CASCADE,
        CONSTRAINT purchase_order_item_suppliers_item_man_id_fkey 
          FOREIGN KEY (item_man_id) 
          REFERENCES %I.purchase_order_items_man(id) ON DELETE CASCADE,
        CONSTRAINT purchase_order_item_suppliers_purchase_order_item_id_fkey 
          FOREIGN KEY (purchase_order_item_id) 
          REFERENCES %I.purchase_order_items_comm(id) ON DELETE CASCADE,
        CONSTRAINT purchase_order_item_suppliers_supplier_id_fkey 
          FOREIGN KEY (supplier_id) 
          REFERENCES %I.suppliers(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_order_item_suppliers_quantity_check CHECK (quantity > 0),
        CONSTRAINT purchase_order_item_suppliers_unit_cost_check CHECK (unit_cost >= 0),
        CONSTRAINT purchase_order_item_suppliers_item_check 
          CHECK ((item_comm_id IS NOT NULL AND item_man_id IS NULL) OR (item_comm_id IS NULL AND item_man_id IS NOT NULL)),
        CONSTRAINT purchase_order_item_suppliers_unique 
          UNIQUE (purchase_order_item_id, supplier_id)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_item_suppliers_item_comm_id_idx ON %I.purchase_order_item_suppliers (item_comm_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_item_suppliers_item_man_id_idx ON %I.purchase_order_item_suppliers (item_man_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_item_suppliers_supplier_id_idx ON %I.purchase_order_item_suppliers (supplier_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_po_item_suppliers_purchase_order_item_id_idx ON %I.purchase_order_item_suppliers (purchase_order_item_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    -- ── purchase_receipts (FK → purchase_orders, suppliers) ── Recepción de mercadería con información de pago.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_receipts (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_number      VARCHAR(50) UNIQUE NOT NULL,
        purchase_order_id   UUID NOT NULL,
        supplier_id         UUID NOT NULL,
        receipt_date        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        status              VARCHAR(20) DEFAULT ''draft'',
        total               NUMERIC(12,2) DEFAULT 0,
        notes               TEXT,
        created_by          UUID,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        payment_method      VARCHAR(50),
        payment_reference   VARCHAR(100),
        paid_at             TIMESTAMP,
        destination_warehouse_id INTEGER
          REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        
        CONSTRAINT purchase_receipts_purchase_order_id_fkey 
          FOREIGN KEY (purchase_order_id) 
          REFERENCES %I.purchase_orders(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipts_supplier_id_fkey 
          FOREIGN KEY (supplier_id) 
          REFERENCES %I.suppliers(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipts_status_check 
          CHECK (status IN (''draft'', ''completed'', ''cancelled'', ''paid''))
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.purchase_receipts
       ADD COLUMN IF NOT EXISTS destination_warehouse_id INTEGER',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'purchase_receipts_destination_warehouse_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'purchase_receipts'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.purchase_receipts
         ADD CONSTRAINT purchase_receipts_destination_warehouse_id_fkey
         FOREIGN KEY (destination_warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.purchase_receipts VALIDATE CONSTRAINT purchase_receipts_destination_warehouse_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipts_order_id_idx ON %I.purchase_receipts (purchase_order_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipts_supplier_id_idx ON %I.purchase_receipts (supplier_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipts_status_idx ON %I.purchase_receipts (status)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipts_receipt_date_idx ON %I.purchase_receipts (receipt_date DESC)', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS purchase_receipts_destination_warehouse_idx
       ON %I.purchase_receipts (destination_warehouse_id)
       WHERE destination_warehouse_id IS NOT NULL',
      p_schema_name
    );
    EXECUTE format(
      'DROP TRIGGER IF EXISTS purchase_receipts_guard_warehouse ON %I.purchase_receipts',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER purchase_receipts_guard_warehouse
      BEFORE INSERT OR UPDATE OF destination_warehouse_id ON %I.purchase_receipts
      FOR EACH ROW
      EXECUTE FUNCTION %I.guard_central_receipt_warehouse()',
      p_schema_name, p_schema_name
    );
    v_table_count := v_table_count + 1;


    -- ── purchase_receipt_requests (idempotencia de recepciones) ── Resultado persistido de solicitudes de recepción.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_receipt_requests (
        request_key VARCHAR(100) PRIMARY KEY,
        purchase_order_id UUID NOT NULL REFERENCES %I.purchase_orders(id) ON DELETE RESTRICT,
        payload_hash VARCHAR(64) NOT NULL,
        response JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS purchase_receipt_requests_order_idx
       ON %I.purchase_receipt_requests (purchase_order_id)',
      p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── purchase_receipt_items (FK → receipt, item_comm, item_man, item_supplier, products) ── Ítems recibidos.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_receipt_items (
        id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_id                      UUID NOT NULL,
        purchase_order_item_comm_id     UUID,
        purchase_order_item_man_id      UUID,
        purchase_order_item_supplier_id UUID,
        product_id                      UUID NOT NULL,
        product_name                    VARCHAR(255) NOT NULL,
        quantity                        NUMERIC(12, 3) NOT NULL,
        unit_cost                       NUMERIC(12, 2) NOT NULL,
        line_total                      NUMERIC(12, 2) NOT NULL,
        notes                           TEXT,
        created_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_receipt_items_receipt_id_fkey 
          FOREIGN KEY (receipt_id) 
          REFERENCES %I.purchase_receipts(id) ON DELETE CASCADE,
          
        CONSTRAINT purchase_receipt_items_comm_id_fkey 
          FOREIGN KEY (purchase_order_item_comm_id) 
          REFERENCES %I.purchase_order_items_comm(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_receipt_items_man_id_fkey 
          FOREIGN KEY (purchase_order_item_man_id) 
          REFERENCES %I.purchase_order_items_man(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_receipt_items_supplier_id_fkey 
          FOREIGN KEY (purchase_order_item_supplier_id) 
          REFERENCES %I.purchase_order_item_suppliers(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_receipt_items_product_id_fkey 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE RESTRICT,
          
        CONSTRAINT purchase_receipt_items_quantity_check 
          CHECK (quantity > 0),
          
        CONSTRAINT purchase_receipt_items_unit_cost_check 
          CHECK (unit_cost >= 0),
          
        -- Check: solo un tipo de item puede estar presente
        CONSTRAINT purchase_receipt_items_item_check 
          CHECK (
            (purchase_order_item_comm_id IS NOT NULL AND purchase_order_item_man_id IS NULL) OR
            (purchase_order_item_comm_id IS NULL AND purchase_order_item_man_id IS NOT NULL)
          )
      )', 
      p_schema_name,  -- purchase_receipt_items
      p_schema_name,  -- purchase_receipts (FK)
      p_schema_name,  -- purchase_order_items_comm (FK)
      p_schema_name,  -- purchase_order_items_man (FK)
      p_schema_name,  -- purchase_order_item_suppliers (FK)
      p_schema_name   -- products (FK)
    );

    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_receipt_id_idx ON %I.purchase_receipt_items (receipt_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_comm_id_idx ON %I.purchase_receipt_items (purchase_order_item_comm_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_man_id_idx ON %I.purchase_receipt_items (purchase_order_item_man_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_product_id_idx ON %I.purchase_receipt_items (product_id)', p_schema_name, p_schema_name);



    -- ── purchase_receipt_items_comm (FK → receipt, purchase_order_item_comm, product, supplier) ── Ítems recibidos de compras comerciales.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_receipt_items_comm (
        id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_id                      UUID NOT NULL,
        purchase_order_item_comm_id     UUID NOT NULL,
        product_id                      UUID NOT NULL,
        product_name                    VARCHAR(255) NOT NULL,
        quantity                        INTEGER NOT NULL,
        unit_cost                       NUMERIC(12,2) NOT NULL,
        line_total                      NUMERIC(12,2) NOT NULL,
        purchase_order_item_supplier_id UUID,
        notes                           TEXT,
        created_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_receipt_items_comm_receipt_id_fkey 
          FOREIGN KEY (receipt_id) 
          REFERENCES %I.purchase_receipts(id) ON DELETE CASCADE,
        CONSTRAINT purchase_receipt_items_comm_purchase_order_item_comm_id_fkey 
          FOREIGN KEY (purchase_order_item_comm_id) 
          REFERENCES %I.purchase_order_items_comm(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_comm_product_id_fkey 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_comm_purchase_order_item_supplier_i_fkey 
          FOREIGN KEY (purchase_order_item_supplier_id) 
          REFERENCES %I.purchase_order_item_suppliers(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_comm_quantity_check CHECK (quantity > 0),
        CONSTRAINT purchase_receipt_items_comm_unit_cost_check CHECK (unit_cost >= 0)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_comm_receipt_idx ON %I.purchase_receipt_items_comm (receipt_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_comm_order_item_idx ON %I.purchase_receipt_items_comm (purchase_order_item_comm_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_comm_product_idx ON %I.purchase_receipt_items_comm (product_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── purchase_receipt_items_man (FK → receipt, purchase_order_item_man, raw_material, supplier) ── Ítems recibidos de compras manufacturadas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.purchase_receipt_items_man (
        id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        receipt_id                      UUID NOT NULL,
        purchase_order_item_man_id     UUID NOT NULL,
        raw_material_id                 UUID NOT NULL,
        raw_material_name               VARCHAR(255) NOT NULL,
        quantity                        NUMERIC(12,3) NOT NULL,
        unit_cost                       NUMERIC(12,2) NOT NULL,
        line_total                      NUMERIC(12,2) NOT NULL,
        purchase_order_item_supplier_id UUID,
        notes                           TEXT,
        created_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT purchase_receipt_items_man_receipt_id_fkey 
          FOREIGN KEY (receipt_id) 
          REFERENCES %I.purchase_receipts(id) ON DELETE CASCADE,
        CONSTRAINT purchase_receipt_items_man_purchase_order_item_man_id_fkey 
          FOREIGN KEY (purchase_order_item_man_id) 
          REFERENCES %I.purchase_order_items_man(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_man_raw_material_id_fkey 
          FOREIGN KEY (raw_material_id) 
          REFERENCES %I.raw_materials(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_man_purchase_order_item_supplier_id_fkey 
          FOREIGN KEY (purchase_order_item_supplier_id) 
          REFERENCES %I.purchase_order_item_suppliers(id) ON DELETE RESTRICT,
        CONSTRAINT purchase_receipt_items_man_quantity_check CHECK (quantity > 0),
        CONSTRAINT purchase_receipt_items_man_unit_cost_check CHECK (unit_cost >= 0)
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_man_receipt_idx ON %I.purchase_receipt_items_man (receipt_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_man_order_item_idx ON %I.purchase_receipt_items_man (purchase_order_item_man_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_purchase_receipt_items_man_raw_material_idx ON %I.purchase_receipt_items_man (raw_material_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── raw_material_supplier_history (FK → raw_materials, suppliers) ── Historial de precios de materias primas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.raw_material_supplier_history (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        raw_material_id UUID NOT NULL,
        supplier_id     UUID NOT NULL,
        last_unit_cost  NUMERIC(12,2),
        last_order_date TIMESTAMP,
        total_orders    INTEGER DEFAULT 0,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT raw_material_supplier_history_raw_material_id_fkey 
          FOREIGN KEY (raw_material_id) 
          REFERENCES %I.raw_materials(id) ON DELETE CASCADE,
        CONSTRAINT raw_material_supplier_history_supplier_id_fkey 
          FOREIGN KEY (supplier_id) 
          REFERENCES %I.suppliers(id) ON DELETE CASCADE,
        CONSTRAINT raw_material_supplier_history_unique 
          UNIQUE (raw_material_id, supplier_id)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_supplier_history_material_idx ON %I.raw_material_supplier_history (raw_material_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_raw_material_supplier_history_supplier_idx ON %I.raw_material_supplier_history (supplier_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── product_supplier_history (FK → products, suppliers) ── Historial de precios y órdenes por proveedor.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.product_supplier_history (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        product_id      UUID NOT NULL,
        supplier_id     UUID NOT NULL,
        last_unit_cost  NUMERIC(12,2),
        last_order_date TIMESTAMP,
        total_orders    INTEGER DEFAULT 0,
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        
        CONSTRAINT product_supplier_history_product_id_fkey 
          FOREIGN KEY (product_id) 
          REFERENCES %I.products(id) ON DELETE CASCADE,
        CONSTRAINT product_supplier_history_supplier_id_fkey 
          FOREIGN KEY (supplier_id) 
          REFERENCES %I.suppliers(id) ON DELETE CASCADE,
        CONSTRAINT product_supplier_history_unique 
          UNIQUE (product_id, supplier_id)
      )', p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_product_supplier_history_product_idx ON %I.product_supplier_history (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_product_supplier_history_supplier_idx ON %I.product_supplier_history (supplier_id)', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;
  
  END IF;

  IF ANY_MATCH(v_modules, 'inventory') OR ANY_MATCH(v_modules, 'purchases') OR
     ANY_MATCH(v_modules, 'activos_retornables') THEN
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.fifo_lots (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        product_id UUID NOT NULL REFERENCES %I.products(id) ON DELETE CASCADE,
        purchase_receipt_id UUID,
        purchase_order_item_comm_id UUID,
        warehouse_id INTEGER REFERENCES %I.warehouses(id) ON DELETE RESTRICT,
        transfer_id UUID,
        transfer_item_id BIGINT,
        production_batch_id UUID,
        source_fifo_lot_id UUID REFERENCES %I.fifo_lots(id) ON DELETE SET NULL,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        remaining_quantity NUMERIC(14,3) NOT NULL CHECK (remaining_quantity >= 0),
        unit_cost NUMERIC(14,4) NOT NULL,
        purchase_date DATE NOT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        %s
      )',
      p_schema_name,
      p_schema_name,
      p_schema_name,
      p_schema_name,
      concat(
        CASE WHEN ANY_MATCH(v_modules, 'purchases') THEN format(
          ', CONSTRAINT fifo_lots_purchase_receipt_id_fkey
               FOREIGN KEY (purchase_receipt_id)
               REFERENCES %I.purchase_receipts(id) ON DELETE SET NULL,
             CONSTRAINT fifo_lots_purchase_order_item_comm_id_fkey
               FOREIGN KEY (purchase_order_item_comm_id)
               REFERENCES %I.purchase_order_items_comm(id) ON DELETE SET NULL',
          p_schema_name, p_schema_name)
        ELSE '' END,
        CASE WHEN to_regclass(format('%I.%I', p_schema_name, 'stock_transfers')) IS NOT NULL THEN format(
          ', CONSTRAINT fifo_lots_transfer_id_fkey
               FOREIGN KEY (transfer_id)
               REFERENCES %I.stock_transfers(id) ON DELETE SET NULL',
          p_schema_name)
        ELSE '' END,
        CASE WHEN to_regclass(format('%I.%I', p_schema_name, 'stock_transfer_items')) IS NOT NULL THEN format(
          ', CONSTRAINT fifo_lots_transfer_item_id_fkey
               FOREIGN KEY (transfer_item_id)
               REFERENCES %I.stock_transfer_items(id) ON DELETE SET NULL',
          p_schema_name)
        ELSE '' END,
        CASE WHEN to_regclass(format('%I.%I', p_schema_name, 'production_batches')) IS NOT NULL THEN format(
          ', CONSTRAINT fifo_lots_production_batch_id_fkey
               FOREIGN KEY (production_batch_id)
               REFERENCES %I.production_batches(id) ON DELETE SET NULL',
          p_schema_name)
        ELSE '' END
      ));
    EXECUTE format(
      'ALTER TABLE %I.fifo_lots
         ADD COLUMN IF NOT EXISTS warehouse_id INTEGER,
         ADD COLUMN IF NOT EXISTS transfer_id UUID,
         ADD COLUMN IF NOT EXISTS transfer_item_id BIGINT,
         ADD COLUMN IF NOT EXISTS production_batch_id UUID,
         ADD COLUMN IF NOT EXISTS source_fifo_lot_id UUID',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'fifo_lots_warehouse_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_warehouse_id_fkey
         FOREIGN KEY (warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_warehouse_id_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'fifo_lots_source_fifo_lot_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_source_fifo_lot_id_fkey
         FOREIGN KEY (source_fifo_lot_id) REFERENCES %I.fifo_lots(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_source_fifo_lot_id_fkey',
        p_schema_name
      );
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'purchase_receipts')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'fifo_lots_purchase_receipt_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_purchase_receipt_id_fkey
         FOREIGN KEY (purchase_receipt_id) REFERENCES %I.purchase_receipts(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_purchase_receipt_id_fkey',
        p_schema_name
      );
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'purchase_order_items_comm')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'fifo_lots_purchase_order_item_comm_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_purchase_order_item_comm_id_fkey
         FOREIGN KEY (purchase_order_item_comm_id) REFERENCES %I.purchase_order_items_comm(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_purchase_order_item_comm_id_fkey',
        p_schema_name
      );
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'stock_transfers')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'fifo_lots_transfer_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_transfer_id_fkey
         FOREIGN KEY (transfer_id) REFERENCES %I.stock_transfers(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_transfer_id_fkey',
        p_schema_name
      );
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'stock_transfer_items')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'fifo_lots_transfer_item_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_transfer_item_id_fkey
         FOREIGN KEY (transfer_item_id) REFERENCES %I.stock_transfer_items(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_transfer_item_id_fkey',
        p_schema_name
      );
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'production_batches')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'fifo_lots_production_batch_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'fifo_lots'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots
         ADD CONSTRAINT fifo_lots_production_batch_id_fkey
         FOREIGN KEY (production_batch_id) REFERENCES %I.production_batches(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.fifo_lots VALIDATE CONSTRAINT fifo_lots_production_batch_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_fifo_lots_product_idx ON %I.fifo_lots (product_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_fifo_lots_receipt_idx ON %I.fifo_lots (purchase_receipt_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_fifo_lots_purchase_date_idx ON %I.fifo_lots (purchase_date)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_fifo_lots_active_idx ON %I.fifo_lots (is_active)', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS fifo_lots_warehouse_fifo_idx
       ON %I.fifo_lots (warehouse_id, product_id, purchase_date, created_at)
       WHERE warehouse_id IS NOT NULL AND is_active = TRUE AND remaining_quantity > 0',
      p_schema_name);
    EXECUTE format(
      'DROP TRIGGER IF EXISTS fifo_lots_guard_warehouse ON %I.fifo_lots',
      p_schema_name
    );
    EXECUTE format('
      CREATE TRIGGER fifo_lots_guard_warehouse
      BEFORE INSERT OR UPDATE OF warehouse_id ON %I.fifo_lots
      FOR EACH ROW EXECUTE FUNCTION %I.guard_active_warehouse_reference()',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;
  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO ACCOUNTING
  -- ═══════════════════════════════════════════════════════════════════════════════
  
  IF ANY_MATCH(v_modules, 'accounting') OR ANY_MATCH(v_modules, 'pos') OR
     ANY_MATCH(v_modules, 'activos_retornables') THEN

    -- Cash summaries read expenses independently of the accounting module.
    -- Keep this minimal ledger available to either shared POS consumer.
    -- ── expense_categories (sin FK) ── Categorías de gastos con nombre único y color.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.expense_categories (
        id         SERIAL PRIMARY KEY,
        name       VARCHAR(100) NOT NULL UNIQUE,
        color      VARCHAR(7)   DEFAULT ''#95a5a6'',
        is_active  BOOLEAN      DEFAULT true,
        created_at TIMESTAMPTZ  DEFAULT NOW(),
        updated_at TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;




    -- ── expenses (FK → expense_categories) ── Gastos operativos del negocio.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.expenses (
        id          SERIAL PRIMARY KEY,
        reference   VARCHAR(100),
        description VARCHAR(500),
        amount      NUMERIC(10,2) NOT NULL DEFAULT 0,
        date        DATE          NOT NULL DEFAULT CURRENT_DATE,
        branch_id   INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        cash_session_id UUID,
        emission_point_id INTEGER,
        category_id INTEGER REFERENCES %I.expense_categories(id) ON DELETE SET NULL,
        supplier    VARCHAR(255),
        notes       TEXT,
        created_by  UUID,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.expenses
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS cash_session_id UUID,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER',
      p_schema_name
    );
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_expenses_date_idx          ON %I.expenses (date)',         p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_expenses_category_id_idx   ON %I.expenses (category_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_expenses_branch_id_date_idx ON %I.expenses (branch_id, date)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_expenses_created_at_idx    ON %I.expenses (created_at DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_expenses_cash_session_id_idx ON %I.expenses (cash_session_id)', p_schema_name, p_schema_name);

    IF ANY_MATCH(v_modules, 'pos') OR ANY_MATCH(v_modules, 'activos_retornables') THEN
    SELECT pg_catalog.format_type(att.atttypid, att.atttypmod)
      INTO v_expense_id_type
    FROM pg_catalog.pg_attribute AS att
    WHERE att.attrelid = to_regclass(format('%I.%I', p_schema_name, 'expenses'))
      AND att.attname = 'id'
      AND NOT att.attisdropped;

    IF v_expense_id_type IS NULL THEN
      RAISE EXCEPTION 'Could not determine expenses.id type for tenant schema %', p_schema_name;
    END IF;

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.cash_drawer_movements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cash_session_id UUID NOT NULL REFERENCES %I.cash_register_sessions(id) ON DELETE RESTRICT,
        branch_id INTEGER NOT NULL REFERENCES %I.branches(id) ON DELETE RESTRICT,
        emission_point_id INTEGER NOT NULL REFERENCES %I.emission_points(id) ON DELETE RESTRICT,
        user_id UUID NOT NULL REFERENCES %I.users(id) ON DELETE RESTRICT,
        authorization_id UUID,
        movement_type VARCHAR(30) NOT NULL
          CHECK (movement_type IN (''drawer_open'', ''withdrawal_pending'', ''withdrawal_cancelled'', ''expense'', ''income_extra'')),
        amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
        payment_method VARCHAR(20)
          CHECK (payment_method IS NULL OR payment_method IN (''cash'', ''card'', ''transfer'')),
        expense_id %s REFERENCES %I.expenses(id) ON DELETE SET NULL,
        income_extra_id INTEGER REFERENCES %I.incomes_extras(id) ON DELETE SET NULL,
        audit_log_id UUID REFERENCES %I.audit_logs(id) ON DELETE SET NULL,
        description TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (expense_id IS NULL OR income_extra_id IS NULL),
        CHECK (
          (movement_type IN (''drawer_open'', ''withdrawal_pending'', ''withdrawal_cancelled'') AND amount = 0)
          OR (movement_type = ''expense'' AND amount > 0 AND expense_id IS NOT NULL)
          OR (movement_type = ''income_extra'' AND amount > 0 AND income_extra_id IS NOT NULL)
        )
      )',
      p_schema_name, p_schema_name, p_schema_name, p_schema_name,
      p_schema_name, v_expense_id_type, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.cash_drawer_movements
         ADD COLUMN IF NOT EXISTS authorization_id UUID',
      p_schema_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX IF NOT EXISTS %I_cash_drawer_movements_authorization_id_uq
       ON %I.cash_drawer_movements (authorization_id)
       WHERE authorization_id IS NOT NULL',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_cash_drawer_movements_session_created_idx
       ON %I.cash_drawer_movements (cash_session_id, created_at)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_cash_drawer_movements_user_created_idx
       ON %I.cash_drawer_movements (user_id, created_at DESC)',
      p_schema_name, p_schema_name);
    END IF;

  END IF;

  IF ANY_MATCH(v_modules, 'accounting') THEN

    -- ── income_categories (sin FK) ── Categorías de ingresos con nombre único y color.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.income_categories (
        id         SERIAL PRIMARY KEY,
        name       VARCHAR(100) NOT NULL UNIQUE,
        color      VARCHAR(7)   DEFAULT ''#27ae60'',
        created_at TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;




    -- ── incomes (FK → income_categories) ── Ingresos del negocio.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.incomes (
        id          SERIAL PRIMARY KEY,
        date        DATE          NOT NULL DEFAULT CURRENT_DATE,
        category_id INTEGER REFERENCES %I.income_categories(id) ON DELETE SET NULL,
        description VARCHAR(500),
        amount      NUMERIC(10,2) NOT NULL DEFAULT 0,
        reference   VARCHAR(100),
        created_by  UUID,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_incomes_date_idx        ON %I.incomes (date)',         p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_incomes_category_id_idx ON %I.incomes (category_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_incomes_created_at_idx  ON %I.incomes (created_at DESC)', p_schema_name, p_schema_name);



    -- ── accounts_payable (sin FK) ── Cuentas por pagar a proveedores.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.accounts_payable (
        id             SERIAL PRIMARY KEY,
        invoice_number VARCHAR(50),
        supplier_name  VARCHAR(255) NOT NULL,
        supplier_id    UUID,
        amount         NUMERIC(10,2) NOT NULL DEFAULT 0,
        paid_amount    NUMERIC(10,2)          DEFAULT 0,
        balance        NUMERIC(10,2)          DEFAULT 0,
        issue_date     DATE         DEFAULT CURRENT_DATE,
        due_date       DATE         NOT NULL,
        paid_date      DATE,
        status         VARCHAR(20)  DEFAULT ''pending'',
        type           VARCHAR(30)  DEFAULT ''purchase'',
        description    TEXT,
        category       VARCHAR(100),
        notes          TEXT,
        branch_id      INTEGER,
        created_at     TIMESTAMPTZ  DEFAULT NOW(),
        updated_at     TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.accounts_payable
       ADD COLUMN IF NOT EXISTS branch_id INTEGER',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conname = 'accounts_payable_branch_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'accounts_payable'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.accounts_payable
         ADD CONSTRAINT accounts_payable_branch_id_fkey
         FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE SET NULL',
        p_schema_name, p_schema_name
      );
    END IF;
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_accounts_payable_status_idx   ON %I.accounts_payable (status)',   p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_accounts_payable_due_date_idx ON %I.accounts_payable (due_date)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_accounts_payable_branch_due_date_idx ON %I.accounts_payable (branch_id, due_date)', p_schema_name, p_schema_name);



    -- ── accounts_payable_payments (FK → accounts_payable) ── Pagos realizados a cuentas por pagar.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.accounts_payable_payments (
        id               SERIAL PRIMARY KEY,
        payable_id       INTEGER NOT NULL REFERENCES %I.accounts_payable(id) ON DELETE CASCADE,
        payment_date     DATE    DEFAULT CURRENT_DATE,
        amount           NUMERIC(10,2) NOT NULL,
        payment_method   VARCHAR(50)   DEFAULT ''cash'',
        reference_number VARCHAR(100),
        created_at       TIMESTAMPTZ   DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_accounts_payable_payments_payable_id_idx ON %I.accounts_payable_payments (payable_id)', p_schema_name, p_schema_name);




  END IF;



  --- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO TABLES (requiere POS)
  -- ═══════════════════════════════════════════════════════════════════════════════
  IF ANY_MATCH(v_modules, 'tables') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.dining_tables (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        table_number     INT NOT NULL UNIQUE,
        seats            INT DEFAULT 4,
        location         VARCHAR(100),
        status           VARCHAR(20) DEFAULT ''available'',
        current_order_id UUID REFERENCES %I.pos_orders(id) ON DELETE SET NULL,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_dining_tables_status_idx ON %I.dining_tables (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO KITCHEN (requiere POS)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'kitchen') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.kitchen_tasks (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id    UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        status      VARCHAR(20) NOT NULL DEFAULT ''pending'',
        priority    INT         DEFAULT 0,
        started_at  TIMESTAMP,
        finished_at TIMESTAMP,
        notes       TEXT,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_kitchen_tasks_status_idx ON %I.kitchen_tasks (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO RESERVATIONS (requiere customers)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'reservations') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.reservations (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id      UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_name    VARCHAR(255),
        party_size       INT         NOT NULL DEFAULT 1,
        reservation_time TIMESTAMP   NOT NULL,
        table_id         UUID,
        status           VARCHAR(20) DEFAULT ''scheduled'',
        notes            TEXT,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_reservations_reservation_time_idx ON %I.reservations (reservation_time)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_reservations_status_idx ON %I.reservations (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO DELIVERY (requiere POS, customers, users)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'delivery') THEN
  
  
    -- ── delivery_orders (FK → pos_orders, customers, users) ── Pedidos de entrega con dirección y repartidor.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.delivery_orders (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id     UUID NOT NULL REFERENCES %I.pos_orders(id) ON DELETE CASCADE,
        customer_id  UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        address      TEXT NOT NULL,
        driver_id    UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        status       VARCHAR(20) DEFAULT ''generated'',
        estimated_at TIMESTAMP,
        delivered_at TIMESTAMP,
        notes        TEXT,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_delivery_orders_status_idx ON %I.delivery_orders (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO ROUTES (requiere users)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'routes') THEN

    -- ── delivery_routes (FK → users) ── Rutas de reparto con repartidor y estado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.delivery_routes (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id   UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        date        DATE        NOT NULL,
        start_point TEXT,
        end_point   TEXT,
        status      VARCHAR(20) DEFAULT ''planned'',
        notes       TEXT,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO TRACKING (requiere users)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'tracking') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.tracking_gps (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id  UUID REFERENCES %I.users(id) ON DELETE CASCADE,
        latitude   NUMERIC(10,7) NOT NULL,
        longitude  NUMERIC(10,7) NOT NULL,
        speed_kmh  NUMERIC(6,2),
        tracked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_tracking_gps_driver_id_tracked_at_idx ON %I.tracking_gps (driver_id, tracked_at DESC)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO APPOINTMENTS (requiere customers)
  -- ═══════════════════════════════════════════════════════════════════════════════
  IF ANY_MATCH(v_modules, 'appointments') THEN

    -- ── services (sin FK) ── Servicios ofrecidos con precio y duración.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.services (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name             VARCHAR(255)  NOT NULL,
        description      TEXT,
        price            NUMERIC(12,2) NOT NULL,
        duration_minutes INT           DEFAULT 30,
        is_active        BOOLEAN       DEFAULT true,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── appointments (FK → services, customers) ── Citas agendadas con servicio y cliente.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.appointments (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        service_id    UUID NOT NULL REFERENCES %I.services(id) ON DELETE RESTRICT,
        customer_id   UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_name VARCHAR(255),
        scheduled_for TIMESTAMP   NOT NULL,
        status        VARCHAR(20) DEFAULT ''scheduled'',
        notes         TEXT,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_appointments_scheduled_for_idx ON %I.appointments (scheduled_for)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_appointments_status_idx ON %I.appointments (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO EMPLOYEES (requiere users para user_id opcional)
  -- ═══════════════════════════════════════════════════════════════════════════════
  IF ANY_MATCH(v_modules, 'employees') THEN

    -- ── worked_hours (FK → employees) ── Horas trabajadas por empleado por fecha.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.worked_hours (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        worked_date DATE         NOT NULL,
        hours       NUMERIC(6,2) NOT NULL DEFAULT 0,
        notes       TEXT,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_worked_hours_employee_id_worked_date_idx ON %I.worked_hours (employee_id, worked_date)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── attendance_records (FK → employees) ── Registros de asistencia.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.attendance_records (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        type        VARCHAR(20) NOT NULL,
        event_time  TIMESTAMP   NOT NULL,
        method      VARCHAR(30),
        location    VARCHAR(100),
        device_info TEXT,
        notes       TEXT,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_attendance_records_employee_id_event_time_idx ON %I.attendance_records (employee_id, event_time)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── employee_schedules (FK → employees) ── Horarios asignados a empleados.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employee_schedules (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id   UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        branch_id     INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        schedule_date DATE NOT NULL,
        shift_start   TIME NOT NULL,
        shift_end     TIME NOT NULL,
        type          VARCHAR(30),
        notes         TEXT,
        created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.employee_schedules ADD COLUMN IF NOT EXISTS branch_id INTEGER',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'employee_schedules_branch_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'employee_schedules'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.employee_schedules
         ADD CONSTRAINT employee_schedules_branch_id_fkey
         FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.employee_schedules VALIDATE CONSTRAINT employee_schedules_branch_id_fkey',
        p_schema_name
      );
    END IF;
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_employee_schedules_employee_id_schedule_date_idx ON %I.employee_schedules (employee_id, schedule_date)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS employee_schedules_branch_date_idx ON %I.employee_schedules (branch_id, schedule_date, shift_start)',
      p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── employee_leaves (FK → employees) ── Solicitudes de permisos y vacaciones.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employee_leaves (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        leave_type  VARCHAR(30) NOT NULL,
        start_date  DATE        NOT NULL,
        end_date    DATE        NOT NULL,
        status      VARCHAR(20) DEFAULT ''pending'',
        notes       TEXT,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_employee_leaves_employee_id_leave_type_start_date_idx ON %I.employee_leaves (employee_id, leave_type, start_date)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── employee_payrolls (FK → employees) ── Nóminas por empleado con período y salarios.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employee_payrolls (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employee_id  UUID NOT NULL REFERENCES %I.employees(id) ON DELETE CASCADE,
        period_start DATE NOT NULL,
        period_end   DATE NOT NULL,
        payment_date DATE,
        base_salary  NUMERIC(12,2) DEFAULT 0,
        total_hours  NUMERIC(10,2) DEFAULT 0,
        extra_hours  NUMERIC(10,2) DEFAULT 0,
        bonuses      NUMERIC(12,2) DEFAULT 0,
        deductions   NUMERIC(12,2) DEFAULT 0,
        gross_salary NUMERIC(12,2) DEFAULT 0,
        net_salary   NUMERIC(12,2) DEFAULT 0,
        status       VARCHAR(20) DEFAULT ''pending'',
        notes        TEXT,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        payment_type VARCHAR(20) DEFAULT ''hourly''
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_employee_payrolls_employee_id_period_idx ON %I.employee_payrolls (employee_id, period_start)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── employee_payroll_details (FK → employee_payrolls) ── Detalles de nómina (ingresos/deducciones).
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.employee_payroll_details (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        payroll_id UUID NOT NULL REFERENCES %I.employee_payrolls(id) ON DELETE CASCADE,
        concept    VARCHAR(100)  NOT NULL,
        type       VARCHAR(20)   NOT NULL,
        amount     NUMERIC(12,2) NOT NULL,
        notes      TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_employee_payroll_details_payroll_id_idx ON %I.employee_payroll_details (payroll_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO CRM (requiere customers, users)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'crm') THEN

    -- ── crm_interactions (FK → customers, users) ── Interacciones con clientes.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.crm_interactions (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
        type        VARCHAR(50) NOT NULL,
        subject     VARCHAR(255),
        description TEXT,
        created_by  UUID REFERENCES %I.users(id) ON DELETE SET NULL,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_crm_interactions_customer_id_idx ON %I.crm_interactions (customer_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── crm_custom_segments (sin FK) ── Segmentos personalizados de clientes con condiciones JSON.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.crm_custom_segments (
        id          SERIAL PRIMARY KEY,
        name        VARCHAR(255) NOT NULL,
        description TEXT,
        color       VARCHAR(20)  DEFAULT ''#6842fe'',
        conditions  JSONB        DEFAULT ''{}''::jsonb,
        created_at  TIMESTAMPTZ  DEFAULT NOW(),
        updated_at  TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── email_campaigns (sin FK) ── Campañas de email marketing.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.email_campaigns (
        id         SERIAL PRIMARY KEY,
        title      VARCHAR(255) NOT NULL,
        subject    VARCHAR(500) NOT NULL,
        content    TEXT         NOT NULL,
        image_url  TEXT,
        is_active  BOOLEAN      DEFAULT true,
        sent_at    TIMESTAMPTZ,
        created_at TIMESTAMPTZ  DEFAULT NOW(),
        updated_at TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_campaigns_is_active_idx ON %I.email_campaigns (is_active)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_campaigns_created_at_idx ON %I.email_campaigns (created_at DESC)', p_schema_name, p_schema_name);

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO LOYALTY (requiere customers)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'loyalty') THEN

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.loyalty_points (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_id  UUID NOT NULL REFERENCES %I.customers(id) ON DELETE CASCADE,
        points       INT  NOT NULL DEFAULT 0,
        type         VARCHAR(20) NOT NULL,
        reference_id UUID,
        notes        TEXT,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_loyalty_points_customer_id_idx ON %I.loyalty_points (customer_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO QUEUE (requiere customers)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'queue') THEN

    -- ── service_queue (FK → customers) ── Cola de atención con ticket y estado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.service_queue (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        queue_type  VARCHAR(50) NOT NULL DEFAULT ''general'',
        ticket_num  INT         NOT NULL,
        customer_id UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        status      VARCHAR(20) DEFAULT ''waiting'',
        called_at   TIMESTAMP,
        served_at   TIMESTAMP,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_service_queue_status_created_at_idx ON %I.service_queue (status, created_at)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO ECOMMERCE (requiere customers, products)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'ecommerce') THEN

    -- ── ecommerce_orders (FK → customers) ── Órdenes de tienda online con estado y total.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.ecommerce_orders (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_number     VARCHAR(50)   NOT NULL UNIQUE,
        customer_id      UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        status           VARCHAR(20)   DEFAULT ''pending'',
        subtotal         NUMERIC(12,2) DEFAULT 0,
        tax_amount       NUMERIC(12,2) DEFAULT 0,
        total            NUMERIC(12,2) NOT NULL DEFAULT 0,
        shipping_address TEXT,
        notes            TEXT,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_ecommerce_orders_status_idx ON %I.ecommerce_orders (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── ecommerce_order_items (FK → ecommerce_orders, products) ── Ítems de órdenes online.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.ecommerce_order_items (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id     UUID NOT NULL REFERENCES %I.ecommerce_orders(id) ON DELETE CASCADE,
        product_id   UUID REFERENCES %I.products(id) ON DELETE RESTRICT,
        product_name VARCHAR(255)  NOT NULL,
        quantity     INT           NOT NULL DEFAULT 1,
        unit_price   NUMERIC(12,2) NOT NULL,
        line_total   NUMERIC(12,2) NOT NULL,
        created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )', p_schema_name, p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;


  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO NOTIFICATIONS (requiere users)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'notifications') THEN

    -- ── notifications (FK → users) ── Notificaciones internas por usuario.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.notifications (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID REFERENCES %I.users(id) ON DELETE CASCADE,
        type       VARCHAR(50) NOT NULL,
        title      VARCHAR(255),
        content    TEXT,
        is_read    BOOLEAN     DEFAULT false,
        sent_at    TIMESTAMPTZ,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_notifications_user_id_is_read_idx ON %I.notifications (user_id, is_read)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── email_templates (sin FK) ── Plantillas de email con asunto y cuerpo.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.email_templates (
        id         SERIAL PRIMARY KEY,
        name       VARCHAR(255) NOT NULL,
        subject    VARCHAR(500) NOT NULL,
        body       TEXT         NOT NULL,
        category   VARCHAR(50)  DEFAULT ''general'',
        is_active  BOOLEAN      DEFAULT true,
        created_at TIMESTAMPTZ  DEFAULT NOW(),
        updated_at TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_templates_is_active_idx  ON %I.email_templates (is_active)',   p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_templates_created_at_idx ON %I.email_templates (created_at DESC)', p_schema_name, p_schema_name);



    -- ── email_logs (sin FK) ── Registro de emails enviados.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.email_logs (
        id               SERIAL PRIMARY KEY,
        template_id      INTEGER,
        recipient        VARCHAR(500),
        recipients       JSONB,
        subject          VARCHAR(500),
        type             VARCHAR(20)  DEFAULT ''single'',
        status           VARCHAR(20)  DEFAULT ''pending'',
        sent_at          TIMESTAMPTZ,
        error_message    TEXT,
        invoice_id       INTEGER,
        invoice_number   VARCHAR(100),
        recipient_count  INTEGER,
        created_at       TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_logs_status_idx     ON %I.email_logs (status)',          p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_email_logs_created_at_idx ON %I.email_logs (created_at DESC)', p_schema_name, p_schema_name);



    -- ── push_subscriptions (sin FK) ── Suscripciones a notificaciones push.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.push_subscriptions (
        id          SERIAL PRIMARY KEY,
        endpoint    TEXT        NOT NULL UNIQUE,
        p256dh      VARCHAR(500) NOT NULL,
        auth        VARCHAR(500) NOT NULL,
        user_agent  TEXT,
        user_id     UUID,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_push_subscriptions_user_id_idx ON %I.push_subscriptions (user_id)', p_schema_name, p_schema_name);



    -- ── push_notifications_history (sin FK) ── Historial de push enviadas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.push_notifications_history (
        id           SERIAL PRIMARY KEY,
        title        VARCHAR(255) NOT NULL,
        body         TEXT,
        icon         VARCHAR(500),
        url          VARCHAR(500),
        sent_count   INTEGER      DEFAULT 0,
        failed_count INTEGER      DEFAULT 0,
        created_by   UUID,
        created_at   TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_push_history_created_at_idx ON %I.push_notifications_history (created_at DESC)', p_schema_name, p_schema_name);



    -- ── scheduled_notifications (sin FK) ── Notificaciones programadas para fecha/hora específica.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.scheduled_notifications (
        id          SERIAL PRIMARY KEY,
        title       VARCHAR(255) NOT NULL,
        message     TEXT         NOT NULL,
        type        VARCHAR(50)  NOT NULL,
        schedule_at TIMESTAMPTZ  NOT NULL,
        sent_at     TIMESTAMPTZ,
        status      VARCHAR(20)  DEFAULT ''pending'',
        error       TEXT,
        created_by  UUID,
        created_at  TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 1;

    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_scheduled_notif_schedule_at_idx ON %I.scheduled_notifications (schedule_at)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_scheduled_notif_status_idx      ON %I.scheduled_notifications (status)',      p_schema_name, p_schema_name);

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO EINVOICING (SRI Ecuador, requiere POS opcional)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'einvoicing') THEN

    -- ── einvoice_config (sin FK) ── Configuración de facturación electrónica: RUC, ambiente, series y certificado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoice_config (
        id                        INT PRIMARY KEY DEFAULT 1,
        ruc                       VARCHAR(13),
        razon_social              VARCHAR(300),
        nombre_comercial          VARCHAR(300),
        direccion_matriz          VARCHAR(300),
        direccion_establecimiento VARCHAR(300),
        contribuyente_especial    VARCHAR(50),
        obligado_contabilidad     BOOLEAN   DEFAULT false,
        ambiente                  VARCHAR(2) DEFAULT ''1'',
        serie_estab               VARCHAR(3) DEFAULT ''001'',
        serie_pto_emision         VARCHAR(3) DEFAULT ''001'',
        secuencial_actual         INT        DEFAULT 1,
        secuencial_credit_notes   INT        DEFAULT 1,
        p12_path                  TEXT,
        p12_password              TEXT,
        p12_base64                TEXT,
        cert_valid_until          DATE,
        has_signature             BOOLEAN   DEFAULT false,
        logo_url                  TEXT,
        updated_at                TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        CONSTRAINT only_one_row CHECK (id = 1)
      )', p_schema_name);
    EXECUTE format(
      'INSERT INTO %I.einvoice_config (id) VALUES (1) ON CONFLICT DO NOTHING',
      p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── einvoices ── Facturas electrónicas emitidas con clave de acceso, estado y XML firmado.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoices (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id       UUID,
        branch_id      INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        invoice_number VARCHAR(20),
        access_key     VARCHAR(49),
        auth_number    VARCHAR(49),
        customer_id    UUID,
        customer_name  VARCHAR(300),
        customer_ruc   VARCHAR(20),
        customer_email VARCHAR(200),
        customer_phone VARCHAR(20),
        subtotal       NUMERIC(10,2) DEFAULT 0,
        iva_amount     NUMERIC(10,2) DEFAULT 0,
        total          NUMERIC(10,2) DEFAULT 0,
        discount_amount NUMERIC(10,2) DEFAULT 0,
        items          JSONB,
        signed_xml     TEXT,
        status         VARCHAR(30) DEFAULT ''pendiente'',
        sri_message    TEXT,
        sri_json       JSONB,
        emission_date  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        auth_date      TIMESTAMP WITH TIME ZONE,
        created_at     TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at     TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        credited_amount NUMERIC(10, 2) DEFAULT 0
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.einvoices
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER',
      p_schema_name
    );


    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_order_id_idx ON %I.einvoices (order_id)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_branch_id_idx ON %I.einvoices (branch_id)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_emission_point_id_idx ON %I.einvoices (emission_point_id)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_status_idx ON %I.einvoices (status)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_access_key_idx ON %I.einvoices (access_key)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_created_at_desc_idx ON %I.einvoices (created_at DESC)',
      p_schema_name, p_schema_name);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_einvoices_discount_amount_idx ON %I.einvoices (discount_amount)',
      p_schema_name, p_schema_name);

    v_table_count := v_table_count + 1;



    -- ── credit_notes (FK → einvoices) ── Notas de crédito electrónicas con motivo y total.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.credit_notes (
        id                   SERIAL PRIMARY KEY,
        invoice_id           UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL,
        reference_invoice    VARCHAR(50),
        credit_note_number   VARCHAR(50),
        reason               TEXT NOT NULL,
        items                JSONB        DEFAULT ''[]'',
        invoice_snapshot     JSONB,
        fiscal_snapshot      JSONB,
        branch_id            INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        emission_point_id    INTEGER REFERENCES %I.emission_points(id) ON DELETE SET NULL,
        subtotal             NUMERIC(10,2) DEFAULT 0,
        iva_amount           NUMERIC(10,2) DEFAULT 0,
        discount_amount      NUMERIC(10,2) DEFAULT 0,
        total                NUMERIC(10,2) DEFAULT 0,
        remaining_balance    NUMERIC(10,2) DEFAULT 0,
        customer_name        VARCHAR(255),
        customer_ruc         VARCHAR(20),
        customer_email       VARCHAR(255),
        status               VARCHAR(20)  DEFAULT ''emitida'',
        access_key           VARCHAR(60),
        auth_number          VARCHAR(60),
        auth_date            TIMESTAMP WITH TIME ZONE,
        signed_xml           TEXT,
        sri_message          TEXT,
        sri_json             JSONB,
        emission_date        TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        created_at           TIMESTAMPTZ  DEFAULT NOW(),
        updated_at           TIMESTAMPTZ  DEFAULT NOW()
      )', p_schema_name, p_schema_name, p_schema_name, p_schema_name);

    EXECUTE format(
      'ALTER TABLE %I.credit_notes
         ADD COLUMN IF NOT EXISTS credit_note_number VARCHAR(50),
         ADD COLUMN IF NOT EXISTS invoice_snapshot JSONB,
         ADD COLUMN IF NOT EXISTS fiscal_snapshot JSONB,
         ADD COLUMN IF NOT EXISTS branch_id INTEGER,
         ADD COLUMN IF NOT EXISTS emission_point_id INTEGER,
         ADD COLUMN IF NOT EXISTS access_key VARCHAR(60),
         ADD COLUMN IF NOT EXISTS auth_number VARCHAR(60),
         ADD COLUMN IF NOT EXISTS auth_date TIMESTAMPTZ,
         ADD COLUMN IF NOT EXISTS signed_xml TEXT,
         ADD COLUMN IF NOT EXISTS sri_message TEXT,
         ADD COLUMN IF NOT EXISTS sri_json JSONB,
         ADD COLUMN IF NOT EXISTS emission_date TIMESTAMPTZ DEFAULT NOW(),
         ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()',
      p_schema_name
    );
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'credit_notes_branch_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'credit_notes'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.credit_notes
         ADD CONSTRAINT credit_notes_branch_id_fkey
         FOREIGN KEY (branch_id) REFERENCES %I.branches(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.credit_notes VALIDATE CONSTRAINT credit_notes_branch_id_fkey',
        p_schema_name
      );
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'credit_notes_emission_point_id_fkey'
        AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'credit_notes'))
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.credit_notes
         ADD CONSTRAINT credit_notes_emission_point_id_fkey
         FOREIGN KEY (emission_point_id) REFERENCES %I.emission_points(id) ON DELETE SET NULL NOT VALID',
        p_schema_name, p_schema_name
      );
      EXECUTE format(
        'ALTER TABLE %I.credit_notes VALIDATE CONSTRAINT credit_notes_emission_point_id_fkey',
        p_schema_name
      );
    END IF;

    -- Índices para mejorar el rendimiento
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_credit_notes_invoice_id_idx ON %I.credit_notes (invoice_id)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_credit_notes_created_at_idx ON %I.credit_notes (created_at DESC)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_credit_notes_status_idx ON %I.credit_notes (status)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_credit_notes_access_key_idx ON %I.credit_notes (access_key)', p_schema_name, p_schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I_credit_notes_credit_note_number_idx ON %I.credit_notes (credit_note_number)', p_schema_name, p_schema_name);

    -- Actualizar contador de tablas
    v_table_count := v_table_count + 1;


    -- ── credit_note_applications ── Aplicación fiscal/comercial de una NC contra deuda.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.credit_note_applications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        credit_note_id INTEGER NOT NULL REFERENCES %I.credit_notes(id) ON DELETE RESTRICT,
        receivable_id INTEGER REFERENCES %I.accounts_receivable(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        status VARCHAR(20) NOT NULL DEFAULT ''applied''
          CHECK (status IN (''applied'', ''reversed'')),
        idempotency_key VARCHAR(100) NOT NULL,
        invoice_snapshot JSONB,
        fiscal_snapshot JSONB,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        reversed_at TIMESTAMPTZ,
        UNIQUE (idempotency_key)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_credit_note_applications_note_idx
       ON %I.credit_note_applications (credit_note_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── credit_note_balances ── Saldo a favor acumulado por cliente.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.credit_note_balances (
        customer_id UUID NOT NULL,
        customer_ruc VARCHAR(20),
        balance NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (customer_id)
      )', p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── refund_requests ── Reembolsos independientes de la aplicación de NC.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.refund_requests (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        credit_note_id INTEGER REFERENCES %I.credit_notes(id) ON DELETE RESTRICT,
        receivable_id INTEGER REFERENCES %I.accounts_receivable(id) ON DELETE RESTRICT,
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        origin TEXT,
        method VARCHAR(50),
        evidence JSONB,
        status VARCHAR(20) NOT NULL DEFAULT ''solicitado''
          CHECK (status IN (''solicitado'', ''aprobado'', ''procesando'', ''confirmado'', ''fallido'')),
        requested_by UUID,
        approved_by UUID,
        executed_by UUID,
        idempotency_key VARCHAR(100) NOT NULL,
        external_reference VARCHAR(200),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        processed_at TIMESTAMPTZ,
        confirmed_at TIMESTAMPTZ,
        failed_at TIMESTAMPTZ,
        failure_reason TEXT,
        UNIQUE (idempotency_key)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_refund_requests_status_idx
       ON %I.refund_requests (status)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

    -- ── customer_returns ── Devolución física vinculada a una NC autorizada.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.customer_returns (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        credit_note_id INTEGER NOT NULL REFERENCES %I.credit_notes(id) ON DELETE RESTRICT,
        invoice_id UUID NOT NULL REFERENCES %I.einvoices(id) ON DELETE RESTRICT,
        customer_id UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_document_number VARCHAR(50) NOT NULL,
        customer_name VARCHAR(255),
        branch_id INTEGER REFERENCES %I.branches(id) ON DELETE SET NULL,
        warehouse_id INTEGER NOT NULL,
        reason TEXT NOT NULL,
        total NUMERIC(12,2) NOT NULL CHECK (total > 0),
        status VARCHAR(20) NOT NULL DEFAULT ''completed''
          CHECK (status IN (''completed'')),
        idempotency_key VARCHAR(100) NOT NULL UNIQUE,
        request_hash CHAR(64) NOT NULL,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )',
      p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_customer_returns_credit_note_idx
       ON %I.customer_returns (credit_note_id, created_at DESC)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_customer_returns_invoice_idx
       ON %I.customer_returns (invoice_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.customer_return_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_return_id UUID NOT NULL
          REFERENCES %I.customer_returns(id) ON DELETE RESTRICT,
        credit_note_item_index INTEGER NOT NULL CHECK (credit_note_item_index >= 0),
        source_index INTEGER NOT NULL CHECK (source_index >= 0),
        product_id UUID,
        description VARCHAR(500) NOT NULL,
        quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
        classification VARCHAR(30) NOT NULL
          CHECK (classification IN (
            ''apto_venta'', ''cuarentena'', ''dañada_no_apta'', ''rechazada'', ''desecho''
          )),
        credit_amount NUMERIC(12,2) NOT NULL CHECK (credit_amount > 0),
        inventory_movement_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (customer_return_id, credit_note_item_index)
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_customer_return_items_product_idx
       ON %I.customer_return_items (product_id)',
      p_schema_name, p_schema_name);

    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.customer_credit_vouchers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer_return_id UUID NOT NULL UNIQUE
          REFERENCES %I.customer_returns(id) ON DELETE RESTRICT,
        credit_note_id INTEGER NOT NULL REFERENCES %I.credit_notes(id) ON DELETE RESTRICT,
        invoice_id UUID NOT NULL REFERENCES %I.einvoices(id) ON DELETE RESTRICT,
        customer_id UUID REFERENCES %I.customers(id) ON DELETE SET NULL,
        customer_document_number VARCHAR(50) NOT NULL,
        customer_name VARCHAR(255),
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        code_hash CHAR(64) NOT NULL UNIQUE,
        code_version INTEGER NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT ''active''
          CHECK (status IN (''active'', ''used'', ''void'')),
        expires_at TIMESTAMPTZ,
        redeemed_order_id UUID,
        redemption_idempotency_key VARCHAR(100) UNIQUE,
        redemption_payload_hash CHAR(64),
        redeemed_by UUID,
        redeemed_session_id UUID,
        redeemed_at TIMESTAMPTZ,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (
          (status = ''used'' AND redeemed_order_id IS NOT NULL
            AND redemption_idempotency_key IS NOT NULL
            AND redemption_payload_hash IS NOT NULL AND redeemed_at IS NOT NULL)
          OR status <> ''used''
        )
      )',
      p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'ALTER TABLE %I.customer_credit_vouchers
       ADD COLUMN IF NOT EXISTS code_version INTEGER NOT NULL DEFAULT 0',
      p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_customer_credit_vouchers_customer_idx
       ON %I.customer_credit_vouchers (customer_document_number, status)',
      p_schema_name, p_schema_name);

    IF to_regclass(format('%I.%I', p_schema_name, 'pos_orders')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'customer_credit_vouchers_redeemed_order_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'customer_credit_vouchers'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.customer_credit_vouchers
         ADD CONSTRAINT customer_credit_vouchers_redeemed_order_id_fkey
         FOREIGN KEY (redeemed_order_id) REFERENCES %I.pos_orders(id) ON DELETE RESTRICT',
        p_schema_name, p_schema_name);
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'cash_register_sessions')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'customer_credit_vouchers_redeemed_session_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'customer_credit_vouchers'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.customer_credit_vouchers
         ADD CONSTRAINT customer_credit_vouchers_redeemed_session_id_fkey
         FOREIGN KEY (redeemed_session_id)
         REFERENCES %I.cash_register_sessions(id) ON DELETE RESTRICT',
        p_schema_name, p_schema_name);
    END IF;

    IF to_regclass(format('%I.%I', p_schema_name, 'warehouses')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'customer_returns_warehouse_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'customer_returns'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.customer_returns
         ADD CONSTRAINT customer_returns_warehouse_id_fkey
         FOREIGN KEY (warehouse_id) REFERENCES %I.warehouses(id) ON DELETE RESTRICT',
        p_schema_name, p_schema_name);
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'products')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'customer_return_items_product_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'customer_return_items'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.customer_return_items
         ADD CONSTRAINT customer_return_items_product_id_fkey
         FOREIGN KEY (product_id) REFERENCES %I.products(id) ON DELETE SET NULL',
        p_schema_name, p_schema_name);
    END IF;
    IF to_regclass(format('%I.%I', p_schema_name, 'inventory_movements')) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conname = 'customer_return_items_inventory_movement_id_fkey'
           AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'customer_return_items'))
       ) THEN
      EXECUTE format(
        'ALTER TABLE %I.customer_return_items
         ADD CONSTRAINT customer_return_items_inventory_movement_id_fkey
         FOREIGN KEY (inventory_movement_id)
         REFERENCES %I.inventory_movements(id) ON DELETE SET NULL',
        p_schema_name, p_schema_name);
    END IF;

    IF to_regclass(format('%I.%I', p_schema_name, 'pos_payments')) IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE %I.pos_payments
         ADD COLUMN IF NOT EXISTS customer_credit_voucher_id UUID',
        p_schema_name);
      EXECUTE format(
        'CREATE UNIQUE INDEX IF NOT EXISTS pos_payments_credit_voucher_unique_idx
         ON %I.pos_payments (customer_credit_voucher_id)
         WHERE customer_credit_voucher_id IS NOT NULL',
        p_schema_name);
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'pos_payments_customer_credit_voucher_id_fkey'
          AND conrelid = to_regclass(format('%I.%I', p_schema_name, 'pos_payments'))
      ) THEN
        EXECUTE format(
          'ALTER TABLE %I.pos_payments
           ADD CONSTRAINT pos_payments_customer_credit_voucher_id_fkey
           FOREIGN KEY (customer_credit_voucher_id)
           REFERENCES %I.customer_credit_vouchers(id)
           ON DELETE RESTRICT',
          p_schema_name, p_schema_name);
      END IF;
    END IF;
    v_table_count := v_table_count + 3;


    -- ── debit_notes ── Notas de débito electrónicas.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.debit_notes (
        id SERIAL PRIMARY KEY,
        invoice_id UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL,
        reference_invoice VARCHAR(50),
        debit_note_number VARCHAR(50),
        reason TEXT NOT NULL,
        additional_value NUMERIC(12,2) DEFAULT 0,
        interest_value NUMERIC(12,2) DEFAULT 0,
        subtotal NUMERIC(12,2) DEFAULT 0,
        iva_amount NUMERIC(12,2) DEFAULT 0,
        total NUMERIC(12,2) DEFAULT 0,
        customer_name VARCHAR(255),
        customer_ruc VARCHAR(20),
        customer_email VARCHAR(255),
        status VARCHAR(20) DEFAULT ''pendiente'',
        access_key VARCHAR(60),
        auth_number VARCHAR(60),
        signed_xml TEXT,
        sri_message TEXT,
        sri_json JSONB,
        emission_date TIMESTAMPTZ DEFAULT NOW(),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;


    -- ── einvoice_voids / remissions / reports / retentions ── Operaciones tributarias.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoice_voids (
        id SERIAL PRIMARY KEY,
        invoice_id UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL,
        invoice_number VARCHAR(50) NOT NULL,
        customer_name VARCHAR(255),
        customer_ruc VARCHAR(20),
        reason TEXT NOT NULL,
        total NUMERIC(12,2) DEFAULT 0,
        void_date DATE,
        status VARCHAR(20) DEFAULT ''pendiente'',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoice_remissions (
        id SERIAL PRIMARY KEY,
        invoice_id UUID REFERENCES %I.einvoices(id) ON DELETE SET NULL,
        number VARCHAR(50),
        emission_date TIMESTAMPTZ,
        status VARCHAR(20) DEFAULT ''pendiente'',
        data JSONB DEFAULT ''{}''::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name, p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoice_reports (
        id SERIAL PRIMARY KEY,
        report_type VARCHAR(50),
        generated_at TIMESTAMPTZ DEFAULT NOW(),
        params JSONB DEFAULT ''{}''::jsonb,
        payload JSONB
      )', p_schema_name);
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.einvoice_retentions (
        id SERIAL PRIMARY KEY,
        number VARCHAR(50),
        emission_date TIMESTAMPTZ,
        supplier_name VARCHAR(255),
        supplier_ruc VARCHAR(20),
        invoice_ref VARCHAR(50),
        base_imponible NUMERIC(12,2) DEFAULT 0,
        total_retenido NUMERIC(12,2) DEFAULT 0,
        detalles JSONB DEFAULT ''[]''::jsonb,
        status VARCHAR(20) DEFAULT ''pendiente'',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )', p_schema_name);
    v_table_count := v_table_count + 4;
  END IF;




  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO RETAIL (requiere POS)
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'retail') THEN

    -- ── retail_settings (sin FK) ── Configuración específica de tienda/retail.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.retail_settings (
        id                       INT PRIMARY KEY DEFAULT 1,
        barcode_scan_enabled     BOOLEAN       DEFAULT true,
        show_stock_in_pos        BOOLEAN       DEFAULT true,
        require_customer_on_sale BOOLEAN       DEFAULT false,
        auto_open_cash_drawer    BOOLEAN       DEFAULT true,
        default_payment_method   VARCHAR(50)   DEFAULT ''cash'',
        price_display_mode       VARCHAR(20)   DEFAULT ''with_tax'',
        low_stock_threshold      INT           DEFAULT 5,
        allow_negative_stock     BOOLEAN       DEFAULT false,
        updated_at               TIMESTAMP     DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT retail_only_one_row CHECK (id = 1)
      )', p_schema_name);
    EXECUTE format(
      'INSERT INTO %I.retail_settings (id) VALUES (1) ON CONFLICT DO NOTHING',
      p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── retail_sessions (FK → users) ── Sesiones de cajero (turnos) con apertura y cierre.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.retail_sessions (
        id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        cashier_id      UUID          REFERENCES %I.users(id) ON DELETE SET NULL,
        cashier_name    VARCHAR(255),
        opening_amount  NUMERIC(14,2) NOT NULL DEFAULT 0,
        closing_amount  NUMERIC(14,2),
        cash_sales      NUMERIC(14,2) DEFAULT 0,
        card_sales      NUMERIC(14,2) DEFAULT 0,
        transfer_sales  NUMERIC(14,2) DEFAULT 0,
        total_sales     NUMERIC(14,2) DEFAULT 0,
        orders_count    INT           DEFAULT 0,
        items_sold      INT           DEFAULT 0,
        discounts_total NUMERIC(14,2) DEFAULT 0,
        status          VARCHAR(20)   DEFAULT ''open'',
        opened_at       TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        closed_at       TIMESTAMP,
        notes           TEXT
      )', p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_retail_sessions_status_idx ON %I.retail_sessions (status)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_retail_sessions_cashier_id_idx ON %I.retail_sessions (cashier_id)',
      p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_retail_sessions_opened_at_idx ON %I.retail_sessions (opened_at DESC)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;



    -- ── retail_session_orders (FK → retail_sessions, pos_orders) ── Relación entre sesiones y órdenes.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.retail_session_orders (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES %I.retail_sessions(id) ON DELETE CASCADE,
        order_id   UUID NOT NULL REFERENCES %I.pos_orders(id)      ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT uq_session_order UNIQUE (order_id)
      )', p_schema_name, p_schema_name, p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_retail_session_orders_session_id_idx ON %I.retail_session_orders (session_id)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- MÓDULO REPORTS
  -- ═══════════════════════════════════════════════════════════════════════════════

  IF ANY_MATCH(v_modules, 'reports') THEN

    -- ── reports_cache (sin FK) ── Caché de reportes generados con tipo, parámetros y payload JSON.
    EXECUTE format('
      CREATE TABLE IF NOT EXISTS %I.reports_cache (
        id           SERIAL PRIMARY KEY,
        report_type  VARCHAR(100) NOT NULL,
        params       JSONB,
        payload      JSONB,
        generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at   TIMESTAMP
      )', p_schema_name);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I_reports_cache_report_type_generated_at_idx ON %I.reports_cache (report_type, generated_at DESC)',
      p_schema_name, p_schema_name);
    v_table_count := v_table_count + 1;

  END IF;



  -- ═══════════════════════════════════════════════════════════════════════════════
  -- DATOS INICIALES
  -- ═══════════════════════════════════════════════════════════════════════════════
  EXECUTE format(
    'INSERT INTO %I.business_profile (id, legal_name) VALUES (1, %L) ON CONFLICT DO NOTHING',
    p_schema_name, v_request.business_name);

  EXECUTE format('
    INSERT INTO %I.settings (key, value)
    VALUES
      (''business_currency'', ''USD''),
      (''business_timezone'', ''America/Guayaquil''),
      (''business_locale'', ''es-EC''),
      (''tax_rate'', ''15'')
    ON CONFLICT (key) DO NOTHING',
    p_schema_name);

  -- DEUDA TÉCNICA: el modelo actual (features por módulo, sin acciones CRUD)
  -- otorga canCreate/canEdit=true por defecto en navigationService.
  -- La granularidad read/create/update/delete se implementa en ES-02
  -- del PLAN MAESTRO.

  EXECUTE format($role_seed$
    INSERT INTO %I.roles (name, description, permissions)
    SELECT $2, $3,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'modulo', module_permissions.module_id,
            'features', module_permissions.feature_ids
          ) ORDER BY module_permissions.module_id
        )
        FROM (
          SELECT bm.module_id,
            COALESCE(
              jsonb_agg(f.id ORDER BY f.code) FILTER (WHERE f.id IS NOT NULL),
              '[]'::jsonb
            ) AS feature_ids
          FROM public.business_modules bm
          LEFT JOIN public.business_features bf
            ON bf.business_id = bm.business_id
           AND bf.is_active IS TRUE
          LEFT JOIN public.features f
            ON f.id = bf.feature_id
           AND f.module_id = bm.module_id
           AND f.is_active IS TRUE
           AND ($4::text[] IS NULL OR f.code = ANY($4::text[]))
           AND ($5::text[] IS NULL OR f.code <> ALL($5::text[]))
          WHERE bm.business_id = $1
            AND bm.is_active IS TRUE
          GROUP BY bm.module_id
        ) AS module_permissions
      ), '[]'::jsonb)
    WHERE EXISTS (
      SELECT 1 FROM public.business_modules bm
      WHERE bm.business_id = $1 AND bm.is_active IS TRUE
    )
    ON CONFLICT (name) DO NOTHING
  $role_seed$, p_schema_name)
  USING v_request.provisioned_business_id,
        'owner',
        'Acceso total al negocio',
        NULL::text[],
        NULL::text[];

  EXECUTE format($role_seed$
    INSERT INTO %I.roles (name, description, permissions)
    SELECT $2, $3,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'modulo', module_permissions.module_id,
            'features', module_permissions.feature_ids
          ) ORDER BY module_permissions.module_id
        )
        FROM (
          SELECT bm.module_id,
            COALESCE(
              jsonb_agg(f.id ORDER BY f.code) FILTER (WHERE f.id IS NOT NULL),
              '[]'::jsonb
            ) AS feature_ids
          FROM public.business_modules bm
          LEFT JOIN public.business_features bf
            ON bf.business_id = bm.business_id
           AND bf.is_active IS TRUE
          LEFT JOIN public.features f
            ON f.id = bf.feature_id
           AND f.module_id = bm.module_id
           AND f.is_active IS TRUE
           AND ($4::text[] IS NULL OR f.code = ANY($4::text[]))
           AND ($5::text[] IS NULL OR f.code <> ALL($5::text[]))
          WHERE bm.business_id = $1
            AND bm.is_active IS TRUE
          GROUP BY bm.module_id
        ) AS module_permissions
      ), '[]'::jsonb)
    WHERE EXISTS (
      SELECT 1 FROM public.business_modules bm
      WHERE bm.business_id = $1 AND bm.is_active IS TRUE
    )
    ON CONFLICT (name) DO NOTHING
  $role_seed$, p_schema_name)
  USING v_request.provisioned_business_id,
        'admin',
        'Gestión operativa',
        NULL::text[],
        ARRAY['core.users', 'core.roles']::text[];

  IF ANY_MATCH(v_modules, 'pos') THEN
    EXECUTE format($role_seed$
      INSERT INTO %I.roles (name, description, permissions)
      SELECT $2, $3,
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'modulo', module_permissions.module_id,
              'features', module_permissions.feature_ids
            ) ORDER BY module_permissions.module_id
          )
          FROM (
            SELECT bm.module_id,
              COALESCE(
                jsonb_agg(f.id ORDER BY f.code) FILTER (WHERE f.id IS NOT NULL),
                '[]'::jsonb
              ) AS feature_ids
            FROM public.business_modules bm
            LEFT JOIN public.business_features bf
              ON bf.business_id = bm.business_id
             AND bf.is_active IS TRUE
            LEFT JOIN public.features f
              ON f.id = bf.feature_id
             AND f.module_id = bm.module_id
             AND f.is_active IS TRUE
             AND ($4::text[] IS NULL OR f.code = ANY($4::text[]))
             AND ($5::text[] IS NULL OR f.code <> ALL($5::text[]))
            WHERE bm.business_id = $1
              AND bm.is_active IS TRUE
            GROUP BY bm.module_id
          ) AS module_permissions
        ), '[]'::jsonb)
      WHERE EXISTS (
        SELECT 1 FROM public.business_modules bm
        WHERE bm.business_id = $1 AND bm.is_active IS TRUE
      )
      ON CONFLICT (name) DO NOTHING
    $role_seed$, p_schema_name)
    USING v_request.provisioned_business_id,
          'cashier',
          'POS y caja',
          ARRAY['pos.sales', 'pos.cash_register', 'inventory.products', 'crm.customers']::text[],
          NULL::text[];
  END IF;

  -- Asegurar roles base independientemente de los módulos activos.
  EXECUTE format('
    INSERT INTO %I.roles (name, description, permissions)
    SELECT r.name, r.description, r.permissions
    FROM (VALUES
      (''owner'', ''Acceso total al negocio'', ''[]''::jsonb),
      (''admin'', ''Gestión operativa'', ''[]''::jsonb),
      (''manager'', ''Gestión operativa'', ''[]''::jsonb),
      (''cashier'', ''POS y caja'', ''[]''::jsonb)
    ) AS r(name, description, permissions)
    ON CONFLICT (name) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.branches (code, name, sri_establishment_code, active)
    VALUES (''MATRIZ'', ''MATRIZ'', ''001'', TRUE)
    ON CONFLICT (code) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    INSERT INTO %I.emission_points
      (branch_id, code, description, sri_environment, is_default, active)
    SELECT b.id, ''001'', ''Punto de emisión 001'', ''1'', TRUE, TRUE
    FROM %I.branches b
    WHERE b.code = ''MATRIZ''
      AND NOT EXISTS (
        SELECT 1 FROM %I.emission_points ep
        WHERE ep.branch_id = b.id AND ep.code = ''001''
      )',
    p_schema_name, p_schema_name, p_schema_name);

  EXECUTE format('
    INSERT INTO %I.warehouses
      (code, name, type, branch_id, description, active)
    SELECT ''CENTRAL'', ''Bodega Central'', ''CENTRAL'', NULL,
           ''Bodega central del negocio'', TRUE
    WHERE NOT EXISTS (
      SELECT 1 FROM %I.warehouses WHERE type = ''CENTRAL''
    )',
    p_schema_name, p_schema_name);

  EXECUTE format('
    INSERT INTO %I.sri_sequences
      (emission_point_id, document_type, current_sequence)
    SELECT ep.id, d.document_type, 0
    FROM %I.emission_points ep
    CROSS JOIN (VALUES (''01''), (''04''), (''05''), (''06''), (''07'')) d(document_type)
    WHERE ep.code = ''001''
    ON CONFLICT (emission_point_id, document_type) DO NOTHING',
    p_schema_name, p_schema_name);

  EXECUTE format('
    INSERT INTO %I.users
      (id, email, password_hash, first_name, last_name, role_id, is_active)
    SELECT pu.id, pu.email, pu.password_hash, pu.first_name, pu.last_name,
           r.id, COALESCE(pu.is_active, TRUE)
    FROM public.users pu
    JOIN %I.roles r ON r.name = ''owner''
    WHERE pu.id = $1
    ON CONFLICT (id) DO NOTHING',
    p_schema_name, p_schema_name)
    USING v_request.user_id;

  EXECUTE format('
    INSERT INTO %I.user_branch_assignments (user_id, branch_id)
    SELECT $1, b.id
    FROM %I.branches b
    WHERE b.code = ''MATRIZ''
    ON CONFLICT (user_id, branch_id) DO NOTHING',
    p_schema_name, p_schema_name)
    USING v_request.user_id;

  EXECUTE '
    INSERT INTO public.business_users
      (business_id, user_id, role_id, is_owner, accepted_at, is_active)
    SELECT $1, $2, r.id, TRUE, NOW(), TRUE
    FROM public.roles r
    WHERE r.code = ''owner''
    ON CONFLICT (business_id, user_id) DO NOTHING'
    USING v_request.provisioned_business_id, v_request.user_id;

  -- ── Tesorería / Caja Central (aditiva e idempotente) ──
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_boxes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
      scope_type VARCHAR(16) NOT NULL CHECK (scope_type IN (''branch'', ''business'')),
      code VARCHAR(30) NOT NULL,
      name VARCHAR(150) NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      opening_date DATE,
      opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0
        CHECK (opening_balance >= 0),
      created_by UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT cash_central_boxes_scope_branch_check CHECK (
        (scope_type = ''branch'' AND branch_id IS NOT NULL)
        OR (scope_type = ''business'' AND branch_id IS NULL)
      )
    )',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS cash_central_boxes_branch_code_uq
     ON %I.cash_central_boxes (branch_id, code)',
    p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS cash_central_boxes_business_only_uq
     ON %I.cash_central_boxes (scope_type)
     WHERE scope_type = ''business''',
    p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_boxes_active_branch_idx
     ON %I.cash_central_boxes (is_active, branch_id)',
    p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_movements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      box_id UUID NOT NULL REFERENCES %I.cash_central_boxes(id) ON DELETE RESTRICT,
      branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
      direction VARCHAR(10) NOT NULL CHECK (direction IN (''in'', ''out'')),
      payment_method VARCHAR(20) NOT NULL
        CHECK (payment_method IN (''cash'', ''card'', ''transfer'', ''other'')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      movement_type VARCHAR(40) NOT NULL,
      withdrawal_subtype VARCHAR(40)
        CHECK (withdrawal_subtype IS NULL
          OR withdrawal_subtype IN (''owner_withdrawal'', ''bank_deposit'')),
      status VARCHAR(20) NOT NULL DEFAULT ''posted''
        CHECK (status IN (''posted'', ''voided'', ''pending'')),
      source_type VARCHAR(60) NOT NULL,
      source_id VARCHAR(100),
      reference_number VARCHAR(100),
      journey_id UUID,
      session_id UUID,
      closing_id INTEGER,
      receivable_id INTEGER,
      purchase_receipt_id UUID,
      expense_id INTEGER,
      transfer_id UUID,
      user_id UUID,
      notes TEXT,
      idempotency_key VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      voided_at TIMESTAMPTZ,
      voided_by UUID
    )',
    p_schema_name, p_schema_name, p_schema_name, p_schema_name,
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS cash_central_movements_idempotency_uq
     ON %I.cash_central_movements (idempotency_key)
     WHERE idempotency_key IS NOT NULL',
    p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS cash_central_closing_method_uq
     ON %I.cash_central_movements (closing_id, payment_method)
     WHERE closing_id IS NOT NULL AND movement_type = ''journey_close''',
    p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_movements_box_created_idx
     ON %I.cash_central_movements (box_id, created_at DESC)',
    p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_movements_branch_method_idx
     ON %I.cash_central_movements (branch_id, payment_method, created_at DESC)',
    p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_movements_source_idx
     ON %I.cash_central_movements (source_type, source_id)',
    p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_movements_journey_session_idx
     ON %I.cash_central_movements (journey_id, session_id)',
    p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_transfers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_box_id UUID NOT NULL REFERENCES %I.cash_central_boxes(id) ON DELETE RESTRICT,
      destination_box_id UUID NOT NULL REFERENCES %I.cash_central_boxes(id) ON DELETE RESTRICT,
      source_branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
      destination_branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
      payment_method VARCHAR(20) NOT NULL
        CHECK (payment_method IN (''cash'', ''card'', ''transfer'', ''other'')),
      amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
      status VARCHAR(20) NOT NULL DEFAULT ''draft''
        CHECK (status IN (''draft'', ''completed'', ''voided'')),
      reference_number VARCHAR(100),
      user_id UUID,
      source_movement_id UUID,
      destination_movement_id UUID,
      idempotency_key VARCHAR(100),
      completed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT cash_central_transfers_boxes_check
        CHECK (source_box_id <> destination_box_id)
    )',
    p_schema_name, p_schema_name, p_schema_name, p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS cash_central_transfers_idempotency_uq
     ON %I.cash_central_transfers (idempotency_key)
     WHERE idempotency_key IS NOT NULL',
    p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_reconciliations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      box_id UUID NOT NULL REFERENCES %I.cash_central_boxes(id) ON DELETE RESTRICT,
      branch_id INTEGER REFERENCES %I.branches(id) ON DELETE RESTRICT,
      scope_type VARCHAR(16) NOT NULL
        CHECK (scope_type IN (''journey'', ''daily'', ''period'', ''closing'')),
      period_from TIMESTAMPTZ NOT NULL,
      period_to TIMESTAMPTZ NOT NULL,
      opening_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
      expected_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
      counted_balance NUMERIC(14,2) NOT NULL DEFAULT 0,
      difference NUMERIC(14,2) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT ''draft''
        CHECK (status IN (''draft'', ''confirmed'', ''adjusted'')),
      notes TEXT,
      confirmed_by UUID,
      confirmed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )',
    p_schema_name, p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS cash_central_reconciliations_box_period_idx
     ON %I.cash_central_reconciliations (box_id, period_from, period_to)',
    p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_reconciliation_methods (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reconciliation_id UUID NOT NULL REFERENCES %I.cash_central_reconciliations(id) ON DELETE CASCADE,
      payment_method VARCHAR(20) NOT NULL
        CHECK (payment_method IN (''cash'', ''card'', ''transfer'', ''other'')),
      opening_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      expected_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      counted_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
      difference NUMERIC(14,2) NOT NULL DEFAULT 0,
      UNIQUE (reconciliation_id, payment_method)
    )',
    p_schema_name, p_schema_name);
  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.cash_central_reconciliation_adjustments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      reconciliation_id UUID NOT NULL
        REFERENCES %I.cash_central_reconciliations(id) ON DELETE RESTRICT,
      changed_by UUID NOT NULL,
      changed_by_label TEXT NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reason TEXT NOT NULL CHECK (BTRIM(reason) <> ''''),
      previous_values JSONB NOT NULL,
      new_values JSONB NOT NULL,
      closed_activity JSONB NOT NULL DEFAULT ''{}''::jsonb
    )',
    p_schema_name, p_schema_name);
  EXECUTE format(
    'CREATE INDEX IF NOT EXISTS %I_cash_central_reconciliation_adjustments_history_idx
     ON %I.cash_central_reconciliation_adjustments (reconciliation_id, changed_at DESC)',
    p_schema_name, p_schema_name);

  -- Caja central BUSINESS única por tenant. No se crean cajas por sucursal automáticamente.
  EXECUTE format('
    INSERT INTO %I.cash_central_boxes
      (branch_id, scope_type, code, name, is_active, opening_balance)
    SELECT NULL, ''business'', ''CENTRAL_BUSINESS'', ''Caja Central General'', TRUE, 0
    WHERE NOT EXISTS (
      SELECT 1
      FROM %I.cash_central_boxes
      WHERE scope_type = ''business''
    )
    ON CONFLICT DO NOTHING',
    p_schema_name, p_schema_name);

  IF to_regclass(format('%I.%I', p_schema_name, 'expenses')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.expenses
        ADD COLUMN IF NOT EXISTS payment_method VARCHAR(20),
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_movement_id UUID,
        ADD COLUMN IF NOT EXISTS reference_type VARCHAR(40),
        ADD COLUMN IF NOT EXISTS reference_id VARCHAR(100)',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'purchase_receipts')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.purchase_receipts
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_movement_id UUID',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'accounts_payable_payments')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.accounts_payable_payments
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_movement_id UUID,
        ADD COLUMN IF NOT EXISTS branch_id INTEGER',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'receivable_payments')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.receivable_payments
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_movement_id UUID,
        ADD COLUMN IF NOT EXISTS branch_id INTEGER',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'pos_payments')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.pos_payments
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_movement_id UUID',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'cash_register_closing')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.cash_register_closing
        ADD COLUMN IF NOT EXISTS cash_central_box_id UUID,
        ADD COLUMN IF NOT EXISTS central_posted_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS central_post_status VARCHAR(20),
        ADD COLUMN IF NOT EXISTS central_consolidation_movement_ids JSONB',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'accounts_receivable')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.accounts_receivable
        ADD COLUMN IF NOT EXISTS central_movement_id UUID',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'accounts_payable')) IS NOT NULL THEN
    EXECUTE format('
      ALTER TABLE %I.accounts_payable
        ADD COLUMN IF NOT EXISTS central_movement_id UUID',
      p_schema_name);
  END IF;

  IF to_regclass(format('%I.%I', p_schema_name, 'expenses')) IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS expenses_treasury_idx
       ON %I.expenses (branch_id, payment_method, date)',
      p_schema_name);
  END IF;
  IF to_regclass(format('%I.%I', p_schema_name, 'receivable_payments')) IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS receivable_payments_treasury_idx
       ON %I.receivable_payments (branch_id, payment_method, paid_at DESC)',
      p_schema_name);
  END IF;
  IF to_regclass(format('%I.%I', p_schema_name, 'accounts_payable_payments')) IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS accounts_payable_payments_treasury_idx
       ON %I.accounts_payable_payments (branch_id, payment_method, payment_date DESC)',
      p_schema_name);
  END IF;
  IF to_regclass(format('%I.%I', p_schema_name, 'pos_payments')) IS NOT NULL THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS pos_payments_treasury_idx
       ON %I.pos_payments (payment_method, paid_at DESC)',
      p_schema_name);
  END IF;

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.schema_migrations (
      id SERIAL PRIMARY KEY,
      version VARCHAR(50) NOT NULL UNIQUE,
      module VARCHAR(100) NOT NULL,
      description TEXT,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )',
    p_schema_name);
  EXECUTE format('
    INSERT INTO %I.schema_migrations (version, module, description)
    VALUES
      (''core_00001-add-pos-order-inventory-processed-at'', ''core'', ''00001-add-pos-order-inventory-processed-at.sql''),
      (''core_00002-create-receivable-payments'', ''core'', ''00002-create-receivable-payments.sql''),
      (''core_00037-treasury-cash-central'', ''core'', ''00037-treasury-cash-central.sql''),
      (''einvoicing_00001-add-p12-base64'', ''einvoicing'', ''00001-add-p12-base64.sql'')
    ON CONFLICT (version) DO NOTHING',
    p_schema_name);

  EXECUTE format('
    CREATE TABLE IF NOT EXISTS %I.tenant_provisioning_manifest (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      provisioner_version INTEGER NOT NULL,
      modules TEXT[] NOT NULL,
      schema_signature TEXT NOT NULL,
      tables_created INTEGER NOT NULL,
      structural_signature TEXT,
      table_count INTEGER,
      provisioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )',
    p_schema_name);
  EXECUTE format(
    'ALTER TABLE %I.tenant_provisioning_manifest
       ADD COLUMN IF NOT EXISTS structural_signature TEXT,
       ADD COLUMN IF NOT EXISTS table_count INTEGER',
    p_schema_name);
  EXECUTE v_signature_sql INTO v_current_signature USING p_schema_name;
  SELECT COUNT(*)
    INTO v_table_count
  FROM information_schema.tables
  WHERE table_schema = p_schema_name
    AND table_type = 'BASE TABLE';
  EXECUTE format('
    INSERT INTO %I.tenant_provisioning_manifest
      (singleton, provisioner_version, modules, schema_signature, tables_created,
       structural_signature, table_count)
    VALUES (TRUE, 3, $1, $2, $3, $2, $3)
    ON CONFLICT (singleton) DO UPDATE SET
      provisioner_version = EXCLUDED.provisioner_version,
      modules = EXCLUDED.modules,
      schema_signature = EXCLUDED.schema_signature,
      tables_created = EXCLUDED.tables_created,
      structural_signature = EXCLUDED.structural_signature,
      table_count = EXCLUDED.table_count,
      provisioned_at = NOW()',
    p_schema_name)
    USING v_expected_modules, v_current_signature, v_table_count;

  -- ═══════════════════════════════════════════════════════════════════════════════
  -- RESULTADO
  -- ═══════════════════════════════════════════════════════════════════════════════
  v_result := v_result || jsonb_build_object(
    'success',         true,
    'schema_name',     p_schema_name,
    'tables_created',  v_table_count,
    'modules_enabled', v_modules,
    'provisioned_at',  CURRENT_TIMESTAMP,
    'idempotent',      FALSE
  );
  RETURN v_result;

EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object(
    'success', false,
    'error',   SQLERRM,
    'hint',    SQLSTATE
  );
END;
$$ LANGUAGE plpgsql;

