-- Fork migration 160: the HTML tools that ship with the fork (src/html-tools-bundled/) are installed once, DISABLED, the first time a sysadmin
-- opens the tools list; this table remembers which ones were installed so that a tool a sysadmin deleted is not brought back.
CREATE TABLE IF NOT EXISTS `custom_html_tool_bundled` (
  `bundle_key` VARCHAR(64) NOT NULL,
  `tool_id` INT UNSIGNED NULL DEFAULT NULL,
  `seeded_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`bundle_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
