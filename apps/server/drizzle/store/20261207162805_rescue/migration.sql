CREATE TABLE `rescue_artifacts` (
	`id` text PRIMARY KEY,
	`task_id` text NOT NULL,
	`name` text NOT NULL,
	`sha256` text NOT NULL,
	`size` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_rescue_artifacts_task_id_rescue_tasks_id_fk` FOREIGN KEY (`task_id`) REFERENCES `rescue_tasks`(`id`) ON DELETE CASCADE
);

CREATE TABLE `rescue_connections` (
	`id` text PRIMARY KEY,
	`token_hash` text NOT NULL,
	`status` text NOT NULL,
	`issued_at` text NOT NULL,
	`revoked_at` text
);

CREATE TABLE `rescue_tasks` (
	`id` text PRIMARY KEY,
	`connection_id` text,
	`glia_task_id` text NOT NULL,
	`title` text,
	`repo` text NOT NULL,
	`branch` text NOT NULL,
	`base_rev` text NOT NULL,
	`cwd` text NOT NULL,
	`session_id` text,
	`worktree` text,
	`sandbox_id` text,
	`upload_token_hash` text NOT NULL,
	`control_token_hash` text NOT NULL,
	`task_state` text NOT NULL,
	`save_state` text NOT NULL,
	`execution` text NOT NULL,
	`driver` text NOT NULL,
	`bot_id` text,
	`bot_conversation_id` text,
	`control_epoch` integer DEFAULT 0 NOT NULL,
	`saved_at` text,
	`restored_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `fk_rescue_tasks_connection_id_rescue_connections_id_fk` FOREIGN KEY (`connection_id`) REFERENCES `rescue_connections`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_rescue_tasks_bot_id_agents_id_fk` FOREIGN KEY (`bot_id`) REFERENCES `agents`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_rescue_tasks_bot_conversation_id_conversations_id_fk` FOREIGN KEY (`bot_conversation_id`) REFERENCES `conversations`(`id`) ON DELETE SET NULL
);

CREATE UNIQUE INDEX `rescue_artifacts_task_name` ON `rescue_artifacts` (`task_id`,`name`);
CREATE INDEX `rescue_artifacts_sha256` ON `rescue_artifacts` (`sha256`);
CREATE UNIQUE INDEX `rescue_connections_token_hash` ON `rescue_connections` (`token_hash`);
CREATE INDEX `rescue_connections_status` ON `rescue_connections` (`status`);
CREATE UNIQUE INDEX `rescue_tasks_glia_task_id` ON `rescue_tasks` (`glia_task_id`);
CREATE UNIQUE INDEX `rescue_tasks_upload_token_hash` ON `rescue_tasks` (`upload_token_hash`);
CREATE UNIQUE INDEX `rescue_tasks_control_token_hash` ON `rescue_tasks` (`control_token_hash`);
CREATE INDEX `rescue_tasks_created_at` ON `rescue_tasks` (`created_at`);