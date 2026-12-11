ALTER TABLE `library_files` ADD `sent` integer DEFAULT false NOT NULL;
DROP INDEX IF EXISTS `library_files_bot_hash`;
CREATE UNIQUE INDEX `library_files_owner_hash` ON `library_files` (`agent_id`,`hash`) WHERE "library_files"."sent" = 0;