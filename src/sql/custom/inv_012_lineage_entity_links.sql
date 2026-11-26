-- Fork migration inv_012 (database branch): explicit lineage of experiments and resources (items of the standard Resources type). The user adds the
-- parents of an entry by hand (what it repeats, follows up or was made from); nothing is derived from the Links. The lineage of the entries of the Database
-- stays in inventory2inventory. One row = "child_id comes from parent_id", both of the kind in `kind` ('experiments' or 'items'): same-kind links only,
-- so an id is never read in another table. No foreign keys, as with inventory2inventory: a link to a deleted entry stays and is shown as removed.
CREATE TABLE IF NOT EXISTS `lineage_entity_links` (
  `kind` VARCHAR(16) NOT NULL,
  `child_id` INT UNSIGNED NOT NULL,
  `parent_id` INT UNSIGNED NOT NULL,
  `created_by` INT UNSIGNED DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`kind`, `child_id`, `parent_id`),
  KEY `idx_lineage_entity_links_parent` (`kind`, `parent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
