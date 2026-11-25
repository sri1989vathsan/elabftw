-- Fork migration 159: what each user did with the HTML tools lists of their own: a star (bookmarked, listed first) and a hide (hidden from
-- their own lists, restorable). One row per user and tool; a row is removed when both are off. The sysadmin's enabled flag stays global.
CREATE TABLE IF NOT EXISTS `custom_html_tool_user_prefs` (
  `users_id` INT UNSIGNED NOT NULL,
  `tool_id` INT UNSIGNED NOT NULL,
  `bookmarked` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `hidden` TINYINT UNSIGNED NOT NULL DEFAULT 0,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`users_id`, `tool_id`),
  KEY `idx_custom_html_tool_user_prefs_tool` (`tool_id`),
  CONSTRAINT `fk_custom_html_tool_user_prefs_user` FOREIGN KEY (`users_id`) REFERENCES `users` (`userid`) ON DELETE CASCADE,
  CONSTRAINT `fk_custom_html_tool_user_prefs_tool` FOREIGN KEY (`tool_id`) REFERENCES `html_tools` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
