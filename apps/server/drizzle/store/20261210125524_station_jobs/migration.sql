CREATE TABLE `station_cursors` (
	`owner` text PRIMARY KEY,
	`after` integer NOT NULL
);

CREATE TABLE `station_deliveries` (
	`key` text PRIMARY KEY,
	`owner` text NOT NULL,
	`job_id` text NOT NULL,
	`kind` text NOT NULL,
	`job` text NOT NULL,
	`receipt` text
);

CREATE TABLE `station_jobs` (
	`owner` text NOT NULL,
	`id` text NOT NULL,
	`agent_id` text NOT NULL,
	`name` text NOT NULL,
	`base` text NOT NULL,
	`repo` text NOT NULL,
	`reporter` text,
	`card` text,
	CONSTRAINT `station_jobs_pk` PRIMARY KEY(`owner`, `id`)
);

CREATE UNIQUE INDEX `station_job_name` ON `station_jobs` (`owner`,`agent_id`,`name`);