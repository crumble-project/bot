DROP TABLE IF EXISTS `review_results`;

DROP TABLE IF EXISTS `pending_reviews`;

DROP TABLE IF EXISTS `review_counters`;

DROP TABLE IF EXISTS `skill_updates`;

ALTER TABLE `agents` DROP COLUMN `shared_skills`;

ALTER TABLE `agents` DROP COLUMN `review_model`;

ALTER TABLE `agents` DROP COLUMN `review`;

ALTER TABLE `skills` DROP COLUMN `state`;

ALTER TABLE `skills` DROP COLUMN `copied_from_skill_id`;

ALTER TABLE `skills` DROP COLUMN `origin`;
