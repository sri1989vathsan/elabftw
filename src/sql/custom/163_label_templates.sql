-- Fork migration 163: label templates. A user keeps what they set in the Print a label window (the look: format, text size, margins,
-- formatting, texts placed freely; or only the columns: the text lines and their {names}) under a name, to use it again; optionally shared
-- with the team. One JSON payload per template; the dialog and label-print.php know its keys. New table, created once.
CREATE TABLE IF NOT EXISTS `registry_label_templates` (
    `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
    `team` INT UNSIGNED NOT NULL,
    `users_id` INT UNSIGNED NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `kind` VARCHAR(10) NOT NULL DEFAULT 'look',
    `shared` TINYINT(1) NOT NULL DEFAULT 0,
    `payload` JSON NOT NULL,
    `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    KEY `idx_registry_label_templates_team` (`team`, `shared`),
    KEY `idx_registry_label_templates_user` (`users_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
