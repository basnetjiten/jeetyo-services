-- Advisor 0011: pin search_path on the Sprint 6 helper.
ALTER FUNCTION public.fraud_severity_for(int) SET search_path = public;
