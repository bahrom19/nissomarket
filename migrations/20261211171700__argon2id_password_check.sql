-- New/changed passwords must be Argon2id hashes produced by the trusted auth
-- service. Existing rows are not validated by this migration (NOT VALID), so
-- the auth service can migrate legacy hashes after re-authentication.
ALTER TABLE public.users
  ADD CONSTRAINT users_password_argon2id
  CHECK (password_hash LIKE '$argon2id$%') NOT VALID;
