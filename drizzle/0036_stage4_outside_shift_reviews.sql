CREATE TABLE `timesheet_outside_shift_reviews` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`target_key` text NOT NULL,
	`clock_version` text NOT NULL,
	`employee_id` integer NOT NULL,
	`actor_account_id` integer NOT NULL,
	`paid_start` text NOT NULL,
	`paid_end` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`actor_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "timesheet_outside_shift_reviews_bounds_check" CHECK(length(trim("timesheet_outside_shift_reviews"."reason")) > 0 AND "timesheet_outside_shift_reviews"."paid_start" <= "timesheet_outside_shift_reviews"."paid_end")
);
--> statement-breakpoint
CREATE INDEX `timesheet_outside_shift_reviews_target_idx` ON `timesheet_outside_shift_reviews` (`target_key`,`clock_version`,`id`);
--> statement-breakpoint
CREATE TRIGGER timesheet_outside_shift_reviews_no_update BEFORE UPDATE ON timesheet_outside_shift_reviews BEGIN
	SELECT RAISE(ABORT, 'Outside-shift review history is append-only');
END;
--> statement-breakpoint
CREATE TRIGGER timesheet_outside_shift_reviews_no_delete BEFORE DELETE ON timesheet_outside_shift_reviews BEGIN
	SELECT RAISE(ABORT, 'Outside-shift review history is append-only');
END;
