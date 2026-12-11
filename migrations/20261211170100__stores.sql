CREATE TABLE stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  city text NOT NULL,
  address text NOT NULL,
  phone text,
  timezone text NOT NULL DEFAULT 'Asia/Almaty',
  currency char(3) NOT NULL DEFAULT 'KZT',
  locale_default text NOT NULL DEFAULT 'ru',
  is_active boolean NOT NULL DEFAULT true,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stores_code_nonempty CHECK (length(btrim(code)) > 0),
  CONSTRAINT stores_currency_uppercase CHECK (currency = upper(currency)),
  CONSTRAINT stores_locale_default CHECK (locale_default IN ('ru','kk'))
);
