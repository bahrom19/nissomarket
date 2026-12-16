-- Actor context is internal to trusted transition functions. The app role must
-- not be able to set arbitrary actor/reason/request context directly.
REVOKE EXECUTE ON FUNCTION public.app_set_transition_context(uuid,text,text) FROM nissomarket_app;

-- App role memberships are verified by tests; no app membership in owner/migrator is granted by bootstrap.
