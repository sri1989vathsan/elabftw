-- Fork migration 164: a label format can give the text more room to the right than the label size minus the margins ("Extra text width", in mm),
-- without a negative right margin. 0 (the default) is the label of before. Added once.
SET @custom_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'registry_label_formats' AND COLUMN_NAME = 'text_extra_mm');
SET @custom_sql = IF(@custom_exists = 0, 'ALTER TABLE `registry_label_formats` ADD COLUMN `text_extra_mm` DECIMAL(5,2) NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE custom_stmt FROM @custom_sql;
EXECUTE custom_stmt;
DEALLOCATE PREPARE custom_stmt;
