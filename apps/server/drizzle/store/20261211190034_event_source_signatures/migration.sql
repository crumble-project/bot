CREATE TABLE `rejected_relay_events` (
	`id` text PRIMARY KEY,
	`stored_at` text NOT NULL
);

ALTER TABLE `event_sources` ADD `signature_scheme` text;
ALTER TABLE `event_sources` ADD `rejected_count` integer DEFAULT 0 NOT NULL;