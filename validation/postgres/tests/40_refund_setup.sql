INSERT INTO users (id, email, full_name, password_hash, status)
VALUES (
  '00000000-0000-0000-0000-000000001001',
  'validator@example.invalid',
  'Validation User',
  repeat('x',60),
  'active'
);
