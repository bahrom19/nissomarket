INSERT INTO stores (id, code, name, city, address, phone, currency, locale_default, settings)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'satpayev', 'Nissomarket', 'Сатпаев', 'ул. Мангилик Ел, 17',
  NULL, 'KZT', 'ru',
  '{"delivery_fee_minor":99000,"free_delivery_from_minor":2000000}'::jsonb
);

INSERT INTO roles (id, code, name, is_system) VALUES
  ('00000000-0000-0000-0000-000000000101', 'owner', 'Owner', true),
  ('00000000-0000-0000-0000-000000000102', 'manager', 'Manager', true),
  ('00000000-0000-0000-0000-000000000103', 'catalog', 'Catalog', true),
  ('00000000-0000-0000-0000-000000000104', 'fulfillment', 'Fulfillment', true),
  ('00000000-0000-0000-0000-000000000105', 'support', 'Support', true);

INSERT INTO permissions (code, description) VALUES
  ('products.read', 'Read products'),
  ('products.write', 'Create and update products'),
  ('products.publish', 'Publish products'),
  ('categories.read', 'Read categories'),
  ('categories.write', 'Manage categories'),
  ('images.upload', 'Upload images'),
  ('inventory.read', 'Read inventory'),
  ('inventory.adjust', 'Adjust inventory'),
  ('orders.read', 'Read orders'),
  ('orders.update', 'Update orders'),
  ('orders.cancel', 'Cancel orders'),
  ('payments.read', 'Read payments'),
  ('payments.write', 'Record payments'),
  ('refunds.read', 'Read refunds'),
  ('refunds.write', 'Create/process refunds'),
  ('refunds.approve', 'Approve refunds'),
  ('customers.read', 'Read customers'),
  ('customers.update', 'Update customers'),
  ('privacy.manage', 'Manage privacy requests'),
  ('promotions.read', 'Read promotions'),
  ('promotions.write', 'Manage promotions'),
  ('employees.read', 'Read employees'),
  ('employees.write', 'Manage employees'),
  ('roles.read', 'Read roles'),
  ('roles.write', 'Manage roles'),
  ('analytics.read', 'Read analytics'),
  ('audit.read', 'Read audit logs'),
  ('settings.read', 'Read settings'),
  ('settings.write', 'Manage settings');

INSERT INTO role_permissions (role_id, permission_id)
SELECT '00000000-0000-0000-0000-000000000101', id FROM permissions;

INSERT INTO role_permissions (role_id, permission_id)
SELECT '00000000-0000-0000-0000-000000000102', id
FROM permissions
WHERE code IN (
  'products.read','products.write','products.publish','categories.read','categories.write',
  'images.upload','inventory.read','inventory.adjust','orders.read','orders.update','orders.cancel',
  'payments.read','payments.write','refunds.read','refunds.write','customers.read','customers.update',
  'privacy.manage','promotions.read','promotions.write','analytics.read','audit.read','settings.read'
);

INSERT INTO role_permissions (role_id, permission_id)
SELECT '00000000-0000-0000-0000-000000000103', id
FROM permissions WHERE code IN ('products.read','products.write','products.publish','categories.read','categories.write','images.upload','inventory.read','orders.read');

INSERT INTO role_permissions (role_id, permission_id)
SELECT '00000000-0000-0000-0000-000000000104', id
FROM permissions WHERE code IN ('orders.read','orders.update','inventory.read','inventory.adjust');

INSERT INTO role_permissions (role_id, permission_id)
SELECT '00000000-0000-0000-0000-000000000105', id
FROM permissions WHERE code IN ('orders.read','customers.read','refunds.read');
