-- Copy the old records, drop dependent tables first, and restore parents first.
-- This keeps foreign keys enabled throughout and preserves historic IDs and data.
CREATE TABLE `stage6_owner_copy_sequences` AS
SELECT name,seq FROM sqlite_sequence WHERE name IN ('conversations','messages','employee_certificates');
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_conversations` AS SELECT * FROM `conversations`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_conversation_members` AS SELECT * FROM `conversation_members`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_messages` AS SELECT * FROM `messages`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_files` AS SELECT * FROM `files`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_employee_certificates` AS SELECT * FROM `employee_certificates`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_document_uploads` AS SELECT * FROM `document_uploads`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_onboarding_document_files` AS SELECT * FROM `onboarding_document_files`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_employee_photos` AS SELECT * FROM `employee_photos`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_message_attachments` AS SELECT * FROM `message_attachments`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_message_mentions` AS SELECT * FROM `message_mentions`;
--> statement-breakpoint
CREATE TABLE `stage6_owner_copy_message_reads` AS SELECT * FROM `message_reads`;
--> statement-breakpoint
DROP TABLE `message_reads`;
--> statement-breakpoint
DROP TABLE `message_mentions`;
--> statement-breakpoint
DROP TABLE `message_attachments`;
--> statement-breakpoint
DROP TABLE `employee_photos`;
--> statement-breakpoint
DROP TABLE `onboarding_document_files`;
--> statement-breakpoint
DROP TABLE `document_uploads`;
--> statement-breakpoint
DROP TABLE `employee_certificates`;
--> statement-breakpoint
DROP TABLE `files`;
--> statement-breakpoint
DROP TABLE `messages`;
--> statement-breakpoint
DROP TABLE `conversation_members`;
--> statement-breakpoint
DROP TABLE `conversations`;
--> statement-breakpoint
CREATE TABLE `conversations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`creator_employee_id` integer,
	`creator_account_id` integer,
	`name` text,
	`archived_at` text,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`creator_employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`creator_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "conversations_creator_check" CHECK(("conversations"."creator_employee_id" IS NULL) <> ("conversations"."creator_account_id" IS NULL))
);
--> statement-breakpoint
INSERT INTO `conversations` (`id`,`creator_employee_id`,`name`,`archived_at`,`version`,`created_at`,`updated_at`)
SELECT `id`,`creator_employee_id`,`name`,`archived_at`,`version`,`created_at`,`updated_at` FROM `stage6_owner_copy_conversations`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_conversations`;
--> statement-breakpoint
CREATE TABLE `conversation_members` (
	`conversation_id` integer NOT NULL,
	`employee_id` integer,
	`account_id` integer,
	`pinned` integer DEFAULT false NOT NULL,
	`muted` integer DEFAULT false NOT NULL,
	`joined_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`left_at` text,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "conversation_members_identity_check" CHECK(("conversation_members"."employee_id" IS NULL) <> ("conversation_members"."account_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_members_conversation_employee_idx` ON `conversation_members` (`conversation_id`,`employee_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_members_conversation_account_idx` ON `conversation_members` (`conversation_id`,`account_id`);
--> statement-breakpoint
CREATE INDEX `conversation_members_employee_idx` ON `conversation_members` (`employee_id`);
--> statement-breakpoint
CREATE INDEX `conversation_members_account_idx` ON `conversation_members` (`account_id`);
--> statement-breakpoint
INSERT INTO `conversation_members` (`conversation_id`,`employee_id`,`pinned`,`muted`,`joined_at`,`left_at`)
SELECT `conversation_id`,`employee_id`,`pinned`,`muted`,`joined_at`,`left_at` FROM `stage6_owner_copy_conversation_members`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_conversation_members`;
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` integer NOT NULL,
	`sender_employee_id` integer,
	`sender_account_id` integer,
	`body` text NOT NULL,
	`sent_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`idempotency_key` text,
	FOREIGN KEY (`conversation_id`,`sender_employee_id`) REFERENCES `conversation_members`(`conversation_id`,`employee_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`,`sender_account_id`) REFERENCES `conversation_members`(`conversation_id`,`account_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "messages_body_check" CHECK(length(trim("messages"."body")) > 0),
	CONSTRAINT "messages_sender_check" CHECK(("messages"."sender_employee_id" IS NULL) <> ("messages"."sender_account_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_idempotency_key_unique` ON `messages` (`idempotency_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_id_conversation_idx` ON `messages` (`id`,`conversation_id`);
--> statement-breakpoint
CREATE INDEX `messages_conversation_sent_idx` ON `messages` (`conversation_id`,`sent_at`);
--> statement-breakpoint
INSERT INTO `messages` (`id`,`conversation_id`,`sender_employee_id`,`body`,`sent_at`,`idempotency_key`)
SELECT `id`,`conversation_id`,`sender_employee_id`,`body`,`sent_at`,`idempotency_key` FROM `stage6_owner_copy_messages`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_messages`;
--> statement-breakpoint
CREATE TABLE `files` (
	`id` text PRIMARY KEY NOT NULL,
	`employee_id` integer,
	`uploaded_by_account_id` integer NOT NULL,
	`object_key` text NOT NULL,
	`file_name` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`uploaded_by_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "files_size_status_check" CHECK("files"."size_bytes" >= 0 AND "files"."status" IN ('pending', 'ready', 'deleted')),
	CONSTRAINT "files_employee_or_messenger_check" CHECK("files"."employee_id" IS NOT NULL OR "files"."object_key" = 'message-attachments/' || "files"."id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `files_object_key_unique` ON `files` (`object_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `files_id_employee_idx` ON `files` (`id`,`employee_id`);
--> statement-breakpoint
CREATE INDEX `files_employee_idx` ON `files` (`employee_id`);
--> statement-breakpoint
INSERT INTO `files` (`id`,`employee_id`,`uploaded_by_account_id`,`object_key`,`file_name`,`content_type`,`size_bytes`,`sha256`,`status`,`created_at`,`updated_at`)
SELECT `id`,`employee_id`,`uploaded_by_account_id`,`object_key`,`file_name`,`content_type`,`size_bytes`,`sha256`,`status`,`created_at`,`updated_at` FROM `stage6_owner_copy_files`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_files`;
--> statement-breakpoint
CREATE TABLE `employee_certificates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`employee_id` integer NOT NULL,
	`name` text NOT NULL,
	`expiration_date` text,
	`file_id` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`file_id`,`employee_id`) REFERENCES `files`(`id`,`employee_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `employee_certificates_employee_expiration_idx` ON `employee_certificates` (`employee_id`,`expiration_date`);
--> statement-breakpoint
INSERT INTO `employee_certificates` (`id`,`employee_id`,`name`,`expiration_date`,`file_id`,`created_at`,`updated_at`)
SELECT `id`,`employee_id`,`name`,`expiration_date`,`file_id`,`created_at`,`updated_at` FROM `stage6_owner_copy_employee_certificates`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_employee_certificates`;
--> statement-breakpoint
CREATE TABLE `document_uploads` (
	`file_id` text PRIMARY KEY NOT NULL,
	`body_hash` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`certificate_id` integer,
	`expiration_date` text,
	`employee_version` integer NOT NULL,
	`expires_at` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL, `is_profile_photo` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "document_upload_kind_check" CHECK("document_uploads"."kind" IN ('certificate', 'onboarding'))
);
--> statement-breakpoint
INSERT INTO `document_uploads` (`file_id`,`body_hash`,`kind`,`title`,`certificate_id`,`expiration_date`,`employee_version`,`expires_at`,`created_at`,`is_profile_photo`)
SELECT `file_id`,`body_hash`,`kind`,`title`,`certificate_id`,`expiration_date`,`employee_version`,`expires_at`,`created_at`,`is_profile_photo` FROM `stage6_owner_copy_document_uploads`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_document_uploads`;
--> statement-breakpoint
CREATE TABLE `onboarding_document_files` (
	`employee_id` integer NOT NULL,
	`document_name` text NOT NULL,
	`file_id` text NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	PRIMARY KEY(`employee_id`, `document_name`),
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`file_id`,`employee_id`) REFERENCES `files`(`id`,`employee_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `onboarding_document_files` (`employee_id`,`document_name`,`file_id`,`created_at`,`updated_at`)
SELECT `employee_id`,`document_name`,`file_id`,`created_at`,`updated_at` FROM `stage6_owner_copy_onboarding_document_files`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_onboarding_document_files`;
--> statement-breakpoint
CREATE TABLE `employee_photos` (
	`employee_id` integer PRIMARY KEY NOT NULL,
	`file_id` text NOT NULL,
	FOREIGN KEY (`employee_id`) REFERENCES `employees`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`file_id`,`employee_id`) REFERENCES `files`(`id`,`employee_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `employee_photos` (`employee_id`,`file_id`)
SELECT `employee_id`,`file_id` FROM `stage6_owner_copy_employee_photos`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_employee_photos`;
--> statement-breakpoint
CREATE TABLE `message_attachments` (
	`file_id` text PRIMARY KEY NOT NULL,
	`conversation_id` integer NOT NULL,
	`message_id` integer,
	`expires_at` text NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`,`conversation_id`) REFERENCES `messages`(`id`,`conversation_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `message_attachments_message_idx` ON `message_attachments` (`conversation_id`,`message_id`);
--> statement-breakpoint
CREATE INDEX `message_attachments_expiry_idx` ON `message_attachments` (`message_id`,`expires_at`);
--> statement-breakpoint
INSERT INTO `message_attachments` (`file_id`,`conversation_id`,`message_id`,`expires_at`)
SELECT `file_id`,`conversation_id`,`message_id`,`expires_at` FROM `stage6_owner_copy_message_attachments`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_message_attachments`;
--> statement-breakpoint
CREATE TABLE `message_mentions` (
	`message_id` integer NOT NULL,
	`conversation_id` integer NOT NULL,
	`employee_id` integer NOT NULL,
	`name` text NOT NULL,
	`notified` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`message_id`, `employee_id`),
	FOREIGN KEY (`message_id`,`conversation_id`) REFERENCES `messages`(`id`,`conversation_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`,`employee_id`) REFERENCES `conversation_members`(`conversation_id`,`employee_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `message_mentions_employee_idx` ON `message_mentions` (`employee_id`,`conversation_id`);
--> statement-breakpoint
INSERT INTO `message_mentions` (`message_id`,`conversation_id`,`employee_id`,`name`,`notified`)
SELECT `message_id`,`conversation_id`,`employee_id`,`name`,`notified` FROM `stage6_owner_copy_message_mentions`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_message_mentions`;
--> statement-breakpoint
CREATE TABLE `message_reads` (
	`message_id` integer NOT NULL,
	`conversation_id` integer NOT NULL,
	`employee_id` integer,
	`account_id` integer,
	`read_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`message_id`,`conversation_id`) REFERENCES `messages`(`id`,`conversation_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`,`employee_id`) REFERENCES `conversation_members`(`conversation_id`,`employee_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conversation_id`,`account_id`) REFERENCES `conversation_members`(`conversation_id`,`account_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "message_reads_identity_check" CHECK(("message_reads"."employee_id" IS NULL) <> ("message_reads"."account_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_reads_message_employee_idx` ON `message_reads` (`message_id`,`employee_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_reads_message_account_idx` ON `message_reads` (`message_id`,`account_id`);
--> statement-breakpoint
INSERT INTO `message_reads` (`message_id`,`conversation_id`,`employee_id`,`read_at`)
SELECT `message_id`,`conversation_id`,`employee_id`,`read_at` FROM `stage6_owner_copy_message_reads`;
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_message_reads`;
--> statement-breakpoint
UPDATE sqlite_sequence AS current SET seq = max(current.seq, previous.seq)
FROM `stage6_owner_copy_sequences` AS previous WHERE current.name = previous.name;
--> statement-breakpoint
INSERT INTO sqlite_sequence (name,seq)
SELECT previous.name,previous.seq FROM `stage6_owner_copy_sequences` AS previous
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence AS current WHERE current.name=previous.name);
--> statement-breakpoint
DROP TABLE `stage6_owner_copy_sequences`;
