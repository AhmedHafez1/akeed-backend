-- Keep the existing row scale while allowing three decimal places for LYD.
-- PostgreSQL requires rebuilding the monitoring view that selects this column.
DO $$
DECLARE
  view_oid oid := to_regclass('public.verification_send_failures');
  view_definition text;
  view_owner name;
  view_options text[];
  view_comment text;
  view_grants jsonb;
  column_grants jsonb;
  privilege record;
BEGIN
  IF EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'orders_total_price_precision_check'
  ) THEN
    RETURN;
  END IF;

  IF view_oid IS NOT NULL THEN
    SELECT pg_get_viewdef(oid), pg_get_userbyid(relowner), reloptions,
           obj_description(oid, 'pg_class'),
           (SELECT jsonb_agg(grant_entry) FROM
             aclexplode(coalesce(relacl, acldefault('r', relowner))) grant_entry)
    INTO view_definition, view_owner, view_options, view_comment, view_grants
    FROM pg_class WHERE oid = view_oid;

    SELECT jsonb_agg(jsonb_build_object(
      'column_name', attname, 'grantee', grantee,
      'privilege_type', privilege_type, 'is_grantable', is_grantable))
    INTO column_grants
    FROM pg_attribute CROSS JOIN LATERAL aclexplode(attacl)
    WHERE attrelid = view_oid AND attnum > 0 AND NOT attisdropped;

    DROP VIEW "public".verification_send_failures;
  END IF;

  ALTER TABLE "public".orders
    ALTER COLUMN total_price TYPE numeric,
    ADD CONSTRAINT orders_total_price_precision_check CHECK (
      abs(total_price) < 10000000000
      AND scale(total_price) <= CASE WHEN currency = 'LYD' THEN 3 ELSE 2 END
    );

  IF view_oid IS NOT NULL THEN
    EXECUTE format('CREATE VIEW "public".verification_send_failures %s AS %s',
      CASE WHEN view_options IS NULL THEN ''
           ELSE format('WITH (%s)', array_to_string(view_options, ', ')) END,
      view_definition);
    EXECUTE format('ALTER VIEW "public".verification_send_failures OWNER TO %I', view_owner);
    EXECUTE format('COMMENT ON VIEW "public".verification_send_failures IS %L', view_comment);

    -- Clear grants from current default privileges before restoring the old ACL.
    FOR privilege IN
      SELECT DISTINCT grantee FROM pg_class
      CROSS JOIN LATERAL aclexplode(coalesce(relacl, acldefault('r', relowner)))
      WHERE oid = 'public.verification_send_failures'::regclass
    LOOP
      EXECUTE format('REVOKE ALL ON "public".verification_send_failures FROM %s',
        CASE WHEN privilege.grantee = 0 THEN 'PUBLIC'
             ELSE quote_ident(pg_get_userbyid(privilege.grantee)) END);
    END LOOP;

    FOR privilege IN
      SELECT * FROM jsonb_to_recordset(coalesce(view_grants, '[]'::jsonb) || coalesce(column_grants, '[]'::jsonb))
        AS item(column_name text, grantee oid, privilege_type text, is_grantable boolean)
    LOOP
      EXECUTE format('GRANT %s%s ON "public".verification_send_failures TO %s%s',
        privilege.privilege_type,
        CASE WHEN privilege.column_name IS NULL THEN ''
             ELSE format(' (%I)', privilege.column_name) END,
        CASE WHEN privilege.grantee = 0 THEN 'PUBLIC'
             ELSE quote_ident(pg_get_userbyid(privilege.grantee)) END,
        CASE WHEN privilege.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
    END LOOP;
  END IF;
END $$;
