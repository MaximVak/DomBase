ALTER TABLE `location_settings` ADD `reviewed_pay_effective_date` text;
--> statement-breakpoint
ALTER TABLE `location_settings` ADD `reviewed_pay_activated_at` text;
--> statement-breakpoint
CREATE TRIGGER reviewed_pay_cutover_once BEFORE UPDATE OF reviewed_pay_effective_date, reviewed_pay_activated_at ON location_settings
WHEN (OLD.reviewed_pay_effective_date IS NOT NULL AND (
    NEW.reviewed_pay_effective_date IS NOT OLD.reviewed_pay_effective_date OR NEW.reviewed_pay_activated_at IS NOT OLD.reviewed_pay_activated_at))
  OR ((NEW.reviewed_pay_effective_date IS NULL) != (NEW.reviewed_pay_activated_at IS NULL))
  OR (NEW.reviewed_pay_effective_date IS NOT NULL AND (
    date(NEW.reviewed_pay_effective_date, '+0 days') IS NOT NEW.reviewed_pay_effective_date OR julianday(NEW.reviewed_pay_activated_at) IS NULL))
BEGIN
  SELECT RAISE(ABORT, 'The reviewed pay cutoff must be valid and can only be set once');
END;
