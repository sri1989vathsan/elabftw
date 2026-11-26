-- Fork migration inv_011 (database branch): the role each parent plays in the lineage of an entry of the database (backbone, insert, primers, template,
-- derived, other). The link itself stays in inventory2inventory (item_id = the entry, link_id = the parent it was made from); a link with no row here is
-- shown as "derived from", so the entries that already have parents need no data migration. No foreign keys, as with inventory2inventory.
CREATE TABLE IF NOT EXISTS `lineage_link_roles` (
  `child_id` INT UNSIGNED NOT NULL,
  `parent_id` INT UNSIGNED NOT NULL,
  `role` VARCHAR(16) NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`child_id`, `parent_id`),
  KEY `idx_lineage_link_roles_parent` (`parent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
