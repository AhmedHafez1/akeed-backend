-- Local development only. The schema that existed before drizzle/0000, which is
-- fully commented out there. Everything after it comes from drizzle/, applied by
-- the backend's runMigrations(). Add schema changes there, not here.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

CREATE TYPE public.verification_status AS ENUM
  ('pending', 'sent', 'delivered', 'confirmed', 'canceled', 'expired', 'failed');

CREATE TABLE public.organizations (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  name text NOT NULL,
  slug text NOT NULL,
  plan_type text DEFAULT 'free',
  wa_phone_number_id text,
  wa_business_account_id text,
  wa_access_token text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT organizations_slug_key UNIQUE (slug),
  CONSTRAINT organizations_plan_type_check CHECK (plan_type IN ('free', 'pro', 'enterprise'))
);

CREATE TABLE public.memberships (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  org_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text DEFAULT 'owner',
  created_at timestamptz DEFAULT now(),
  CONSTRAINT memberships_org_id_user_id_key UNIQUE (org_id, user_id),
  CONSTRAINT memberships_role_check CHECK (role IN ('owner', 'admin', 'viewer')),
  CONSTRAINT memberships_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations (id) ON DELETE CASCADE
);

CREATE TABLE public.integrations (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  org_id uuid NOT NULL,
  platform_type text NOT NULL,
  platform_store_url text NOT NULL,
  access_token text,
  webhook_secret text,
  is_active boolean DEFAULT true,
  last_synced_at timestamptz,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT integrations_platform_type_platform_store_url_key UNIQUE (platform_type, platform_store_url),
  CONSTRAINT integrations_platform_type_check CHECK (platform_type IN ('shopify', 'salla', 'zid', 'woocommerce')),
  CONSTRAINT integrations_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations (id) ON DELETE CASCADE
);

CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  org_id uuid NOT NULL,
  integration_id uuid,
  external_order_id text NOT NULL,
  order_number text,
  customer_phone text NOT NULL,
  customer_name text,
  customer_email text,
  total_price numeric(12, 2),
  currency text DEFAULT 'SAR',
  payment_method text,
  raw_payload jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT unique_external_order_per_integration UNIQUE (integration_id, external_order_id),
  CONSTRAINT orders_integration_id_fkey FOREIGN KEY (integration_id) REFERENCES public.integrations (id) ON DELETE SET NULL,
  CONSTRAINT orders_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations (id) ON DELETE CASCADE
);

CREATE TABLE public.verifications (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  status public.verification_status DEFAULT 'pending',
  wa_message_id text,
  template_name text DEFAULT 'cod_verification',
  language_code text DEFAULT 'ar',
  attempts integer DEFAULT 0,
  last_sent_at timestamptz,
  next_retry_at timestamptz,
  confirmed_at timestamptz,
  canceled_at timestamptz,
  expired_at timestamptz,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT unique_active_verification_per_order UNIQUE (order_id),
  CONSTRAINT verifications_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders (id) ON DELETE CASCADE,
  CONSTRAINT verifications_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations (id) ON DELETE CASCADE
);

CREATE INDEX idx_memberships_org_id ON public.memberships (org_id);
CREATE INDEX idx_memberships_user_id ON public.memberships (user_id);
CREATE INDEX idx_integrations_org_id ON public.integrations (org_id);
CREATE INDEX idx_integrations_platform ON public.integrations (platform_type, is_active);
CREATE INDEX idx_orders_created_at ON public.orders (created_at);
CREATE INDEX idx_orders_external_id ON public.orders (external_order_id);
CREATE INDEX idx_orders_org_id ON public.orders (org_id);
CREATE INDEX idx_orders_phone ON public.orders (customer_phone);
CREATE INDEX idx_verifications_next_retry ON public.verifications (next_retry_at)
  WHERE status IN ('pending', 'sent');
CREATE INDEX idx_verifications_org_id ON public.verifications (org_id);
CREATE INDEX idx_verifications_status ON public.verifications (status);
CREATE INDEX idx_verifications_wa_id ON public.verifications (wa_message_id);

CREATE FUNCTION public.get_user_org_id() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT (current_setting('request.jwt.claims', true)::jsonb ->> 'org_id')::uuid;
$$;

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER update_organizations_updated_at BEFORE UPDATE ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_integrations_updated_at BEFORE UPDATE ON public.integrations
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_orders_updated_at BEFORE UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_verifications_updated_at BEFORE UPDATE ON public.verifications
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Adds the user's newest organization to the access token.
CREATE FUNCTION public.custom_access_token_hook(event jsonb) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
DECLARE
  _org_id uuid;
BEGIN
  SELECT org_id INTO _org_id FROM public.memberships
  WHERE user_id = (event ->> 'user_id')::uuid
  ORDER BY created_at DESC LIMIT 1;

  IF _org_id IS NOT NULL THEN
    event := jsonb_set(event, '{claims, org_id}', to_jsonb(_org_id));
  END IF;
  RETURN event;
END;
$$;

GRANT USAGE ON SCHEMA public TO supabase_auth_admin;
GRANT EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) TO supabase_auth_admin;
REVOKE EXECUTE ON FUNCTION public.custom_access_token_hook(jsonb) FROM PUBLIC, anon, authenticated;

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owners update organizations" ON public.organizations FOR UPDATE TO authenticated
  USING (id IN (SELECT org_id FROM public.memberships WHERE user_id = auth.uid() AND role = 'owner'))
  WITH CHECK (id IN (SELECT org_id FROM public.memberships WHERE user_id = auth.uid() AND role = 'owner'));
CREATE POLICY "Users see their organizations" ON public.organizations FOR SELECT TO authenticated
  USING (id = public.get_user_org_id());
CREATE POLICY "Owners manage memberships" ON public.memberships FOR ALL TO authenticated
  USING (org_id IN (SELECT m.org_id FROM public.memberships m WHERE m.user_id = auth.uid() AND m.role = 'owner'))
  WITH CHECK (org_id IN (SELECT m.org_id FROM public.memberships m WHERE m.user_id = auth.uid() AND m.role = 'owner'));
CREATE POLICY "Users see own memberships" ON public.memberships FOR SELECT TO authenticated
  USING (user_id = auth.uid());
CREATE POLICY "Multi-tenant integrations" ON public.integrations FOR ALL TO authenticated
  USING (org_id = public.get_user_org_id()) WITH CHECK (org_id = public.get_user_org_id());
CREATE POLICY "Service role inserts orders" ON public.orders FOR INSERT TO service_role WITH CHECK (true);
CREATE POLICY "Multi-tenant orders" ON public.orders FOR ALL TO authenticated
  USING (org_id = public.get_user_org_id()) WITH CHECK (org_id = public.get_user_org_id());
CREATE POLICY "Service role updates verifications" ON public.verifications FOR ALL TO service_role
  USING (true) WITH CHECK (true);
CREATE POLICY "Multi-tenant verifications" ON public.verifications FOR ALL TO authenticated
  USING (org_id = public.get_user_org_id()) WITH CHECK (org_id = public.get_user_org_id());
