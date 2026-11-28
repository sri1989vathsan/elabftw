-- Fork migration 162: a label format can keep a free layout: the texts of the label each placed where they were dragged in the preview of the
-- print dialog (a JSON list of {text, x_mm, y_mm, size_mm}, x/y the top-left corner of the text as the label is read). NULL (the default) is
-- the label of before: the lines stacked from the top margin. Nullable, added once.
SET @custom_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'registry_label_formats' AND COLUMN_NAME = 'label_free_layout');
SET @custom_sql = IF(@custom_exists = 0, 'ALTER TABLE `registry_label_formats` ADD COLUMN `label_free_layout` TEXT NULL DEFAULT NULL', 'SELECT 1');
PREPARE custom_stmt FROM @custom_sql;
EXECUTE custom_stmt;
DEALLOCATE PREPARE custom_stmt;
