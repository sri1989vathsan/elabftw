<?php

/**
 * @copyright 2026 eLabFTW contributors
 * @license AGPL-3.0
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use Elabftw\Enums\Storage;
use Elabftw\Exceptions\ImproperActionException;
use League\Flysystem\FilesystemOperator;
use PDO;
use Symfony\Component\Console\Output\OutputInterface;

use function array_flip;
use function array_unique;
use function array_values;
use function date;
use function fclose;
use function fopen;
use function fwrite;
use function hash;
use function json_encode;
use function pathinfo;
use function preg_match_all;
use function rewind;
use function sprintf;

use const JSON_THROW_ON_ERROR;
use const PATHINFO_FILENAME;

/**
 * Apply fork-owned migrations without consuming upstream schema numbers.
 */
final class CustomMigrationRunner
{
    /** @var list<string> */
    public const array MIGRATIONS = array(
        '001_experiment_folders.sql',
        '002_favorite_filters.sql',
        '003_spreadsheet_defaults.sql',
        '004_todolist_deadlines.sql',
        '005_calendar_and_theme.sql',
        '006_todolist_history.sql',
        '007_html_tools.sql',
        '008_pyrat_links.sql',
        '009_ui_descriptions.sql',
        '010_experiment_summaries.sql',
        '011_resource_folders.sql',
        '012_multiple_folder_bookmarks.sql',
        '013_folder_readmes.sql',
        '014_scalability_indexes.sql',
        '015_editor_defaults.sql',
        '016_entity_review_decisions.sql',
        '017_template_version.sql',
        '018_step_details.sql',
        '019_template_version_history.sql',
        '020_template_favorites.sql',
        '021_created_from_version.sql',
        '022_experiment_template_inserts.sql',
        '023_feedback_board.sql',
        '024_feedback_comments.sql',
        '025_todolist_assignment.sql',
        '026_todolist_projects.sql',
        '027_todolist_description_comments.sql',
        '028_openiris_link.sql',
        '029_todolist_multi_assignee.sql',
        '030_labcollector_link.sql',
        '031_todolist_entity_links.sql',
        '032_todolist_steps.sql',
        '033_todolist_status_priority.sql',
        '034_todolist_columns.sql',
        '035_orders.sql',
        '036_order_uploads.sql',
        '037_order_archive.sql',
        '038_order_upload_text.sql',
        '039_notif_mentioned.sql',
        '040_order_items.sql',
        '041_notif_task_assigned.sql',
        '042_todolist_columns_per_project.sql',
        '043_order_upload_extraction_status.sql',
        '044_order_upload_extraction_processing.sql',
        '045_orders_fulltext_search.sql',
        '046_project_details_and_pinning.sql',
        '047_order_reference_status.sql',
        '048_order_procurement_tags.sql',
        '049_entity_order_links.sql',
        '050_todolist_project_archive.sql',
        '051_todolist_project_ordering.sql',
        '052_notif_order_status_changed.sql',
        '053_order_backlogged_status.sql',
        '054_order_labcollector_link.sql',
        '055_order_reminder.sql',
        '056_todolist_subprojects.sql',
        '057_todolist_column_visibility.sql',
        '058_order_reminder_index.sql',
        '059_order_common_flag.sql',
        '060_order_changed_notification.sql',
        '061_notif_mentioned_feedback.sql',
        '062_todolist_project_entity_links.sql',
        '063_announcements.sql',
        '064_announcement_pinned.sql',
        '065_announcement_image_and_reactions.sql',
        '066_step_todolist_links.sql',
        '067_announcement_reactions_multi.sql',
        '068_announcement_uploads.sql',
        '069_todolist_task_archive.sql',
        '070_todolist_archived_index.sql',
        '071_order_autoarchive.sql',
        '072_order_autoarchive_status.sql',
        '073_order_autoarchive_rules.sql',
        '074_order_autoadvance_procurement.sql',
        '075_todolist_updated_tracking.sql',
        '076_todolist_fulltext_search.sql',
        '077_order_autoadvance_attachment.sql',
        '078_order_attachments_default_open.sql',
        '079_moorlab_wiki_link.sql',
        '080_ethis_link.sql',
        '081_moorlab_zoom_link.sql',
        '082_folder_permissions.sql',
        '083_order_my_reference_status.sql',
        '084_order_pinned_all_status.sql',
        '085_order_templates.sql',
        '086_order_template_uploads.sql',
        '087_reference_not_pinned.sql',
        '088_reference_pinned_again.sql',
        '089_notif_mentioned_entry.sql',
        '090_step_mentions.sql',
        '091_notif_step_finished.sql',
        '092_step_mentions_assigner.sql',
        '093_todolist_repeat.sql',
        '094_order_date.sql',
        '095_order_upload_procurement_tags.sql',
        '096_project_canvas.sql',
        '097_order_collected_status.sql',
        '098_order_sheet_items.sql',
        '099_order_sheets.sql',
        '100_order_sheet_basket_seen.sql',
        '101_notif_order_collected.sql',
        '102_folder_view_preference.sql',
        '103_other_links.sql',
        '104_order_procurement_index.sql',
        '105_folder_tree_covering_indexes.sql',
        '106_order_upload_procurement_index.sql',
        '107_orders_list_index.sql',
        '108_google_tasks_admin_setting.sql',
        '109_todolist_duration.sql',
        // label printing (same files and numbers as on the database branch, which lists them in its own InventoryMigrations)
        '122_registry_label_formats.sql',
        '123_registry_label_bottom_margin.sql',
        '153_user_ui_prefs.sql',
        '154_user_ui_size.sql',
        '155_label_format_fisher.sql',
        '156_orders_autocollect_on_sheet.sql',
        '157_team_feature_toggles.sql',
        '158_notification_category_range.sql',
        '159_html_tool_user_prefs.sql',
        '160_html_tool_bundled.sql',
        '161_html_tools_setting.sql',
        '162_label_free_layout.sql',
        '163_label_templates.sql',
        '164_label_text_extra.sql',
    );

    private Db $Db;

    /** @param list<string>|null $migrationsOverride only ever set by tests -- production always uses self::all() */
    public function __construct(
        private readonly int $officialSchema,
        private readonly FilesystemOperator $filesystem,
        private readonly ?OutputInterface $output = null,
        private readonly ?array $migrationsOverride = null,
    ) {
        $this->Db = Db::getConnection();
    }

    /** @return list<string> */
    private function migrationList(): array
    {
        return $this->migrationsOverride ?? self::all();
    }

    /**
     * Every migration the runner applies: the shared list, then the ones of the database (inventory) branch, which keeps its own list in
     * its own file so the two branches never edit the same lines of this file.
     *
     * @return list<string>
     */
    public static function all(): array
    {
        return array(...self::MIGRATIONS, ...InventoryMigrations::MIGRATIONS);
    }

    /**
     * Usability and Orders assign different filenames/numbers to a handful
     * of otherwise-identical migrations (e.g. usability's
     * 035_notif_mentioned.sql is byte-for-byte the same change as Orders'
     * 039_notif_mentioned.sql). Tracking by filename alone means a database
     * that moves from one branch to the other would see its own branch's
     * filename as never having run and try the same schema change again --
     * harmless for a guarded ALTER TABLE like these, but not guaranteed in
     * general, and not something to rely on. If this exact migration's
     * checksum already ran under some other filename, record it under this
     * one too (so this branch's own future runs recognize it via a normal
     * filename lookup) without re-executing the SQL.
     *
     * @return list<string>
     */
    public function getPending(): array
    {
        $this->assertOfficialSchemaIsCurrent();
        $this->ensureLedger();
        $applied = $this->getApplied();
        $appliedChecksums = array_flip($applied);
        $pending = array();
        foreach ($this->migrationList() as $migration) {
            if (!$this->filesystem->fileExists($migration)) {
                throw new ImproperActionException(sprintf('Custom migration file is missing: %s', $migration));
            }
            $checksum = hash('sha256', $this->filesystem->read($migration));
            if (isset($applied[$migration])) {
                if ($applied[$migration] !== $checksum) {
                    throw new ImproperActionException(sprintf(
                        'Applied custom migration %s was modified. Add a new migration instead.',
                        $migration,
                    ));
                }
                continue;
            }
            if (isset($appliedChecksums[$checksum])) {
                $this->recordAppliedWithoutRunning($migration, $checksum);
                continue;
            }
            if ($this->isReplaced($migration)) {
                $this->recordAppliedWithoutRunning($migration, $checksum);
                continue;
            }
            $pending[] = $migration;
        }
        return $pending;
    }

    public function migrate(): int
    {
        $pending = $this->getPending();
        $Sql = new Sql($this->filesystem, $this->output);
        foreach ($pending as $migration) {
            $this->backupIfDestructive($migration);
            $Sql->execFile($migration);
            $checksum = hash('sha256', $this->filesystem->read($migration));
            $req = $this->Db->prepare(
                'INSERT INTO custom_schema_migrations (migration, checksum) VALUES (:migration, :checksum)',
            );
            $req->bindValue(':migration', $migration);
            $req->bindValue(':checksum', $checksum);
            $this->Db->execute($req);
        }
        return count($pending);
    }

    /**
     * A migration is not run inside a transaction (its DDL statements would
     * auto-commit each one regardless -- MySQL has no transactional DDL),
     * so there is nothing to roll back from a problem only discovered
     * after the fact. As a safety net, before running a migration that
     * drops a column or table, dump that table's current full contents --
     * cheap, and it's the data such a statement could make unrecoverable.
     * Only the table(s) actually named in a DROP COLUMN/TABLE are dumped
     * (not every custom_* table), and each is streamed straight from the
     * result set to storage one row at a time rather than built up as one
     * big in-memory array/JSON string, so this stays cheap even once
     * calendar history, extracted PDF text, etc. have grown large.
     *
     * This is not a substitute for a real backup before a major upgrade --
     * the mysqldump binary lives in the mysql container, not this one:
     *   docker exec <mysql container> mysqldump -u root -p"$MYSQL_ROOT_PASSWORD" \
     *     --databases elabftw --result-file=/tmp/pre-upgrade-backup.sql
     *     && docker cp <mysql container>:/tmp/pre-upgrade-backup.sql .
     * Take that before running `bin/console custom:db:update` for the
     * first time after upgrading to a version with a new destructive
     * migration -- this method is just a narrower, automatic last resort.
     */
    private function backupIfDestructive(string $migration): void
    {
        $sql = $this->filesystem->read($migration);
        $tables = $this->getDroppedFromTables($sql);
        if ($tables === array()) {
            return;
        }
        $backupFs = Storage::EXPORTS->getStorage()->getFs();
        $timestamp = date('Y-m-d_His');
        $migrationName = pathinfo($migration, PATHINFO_FILENAME);
        foreach ($tables as $table) {
            $filename = sprintf('pre-migration-backup_%s_%s_%s.jsonl', $timestamp, $migrationName, $table);
            $stream = fopen('php://temp', 'w+b');
            if ($stream === false) {
                continue; // best-effort safety net -- never block the migration itself on this
            }
            $req = $this->Db->q(sprintf('SELECT * FROM `%s`', $table));
            while (($row = $req->fetch(PDO::FETCH_ASSOC)) !== false) {
                fwrite($stream, json_encode($row, JSON_THROW_ON_ERROR) . "\n");
            }
            rewind($stream);
            $backupFs->writeStream($filename, $stream);
            fclose($stream);
            $this->output?->writeln(sprintf(
                '<comment>%s drops from `%s` -- backed it up to exports/%s first.</comment>',
                $migration,
                $table,
                $filename,
            ));
        }
    }

    /**
     * Best-effort: the table names a migration's DROP COLUMN/TABLE
     * statements target. The dynamic guarded-ALTER pattern this codebase's
     * migrations use embeds the real DDL as a single-quoted string
     * literal (e.g. 'ALTER TABLE custom_orders DROP COLUMN item_id'), so
     * matching stops at the closing quote rather than assuming any
     * particular statement structure around it.
     *
     * @return list<string>
     */
    private function getDroppedFromTables(string $sql): array
    {
        $tables = array();
        if (preg_match_all('/ALTER\s+TABLE\s+`?(\w+)`?[^\']*?DROP\s+(?:COLUMN|TABLE)/i', $sql, $matches)) {
            $tables = array(...$tables, ...$matches[1]);
        }
        if (preg_match_all('/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?`?(\w+)`?/i', $sql, $matches)) {
            $tables = array(...$tables, ...$matches[1]);
        }
        return array_values(array_unique($tables));
    }

    private function assertOfficialSchemaIsCurrent(): void
    {
        if ($this->officialSchema !== SchemaVersionChecker::REQUIRED_SCHEMA) {
            throw new ImproperActionException(sprintf(
                'Official database schema must be updated first (current: %d, required: %d). Run bin/console db:update.',
                $this->officialSchema,
                SchemaVersionChecker::REQUIRED_SCHEMA,
            ));
        }
    }

    private function ensureLedger(): void
    {
        $this->Db->q(
            'CREATE TABLE IF NOT EXISTS custom_schema_migrations (
                migration VARCHAR(128) NOT NULL,
                checksum CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
                applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (migration)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
        );
    }

    /** @return array<string, string> */
    private function getApplied(): array
    {
        $req = $this->Db->q('SELECT migration, checksum FROM custom_schema_migrations ORDER BY migration');
        $applied = array();
        while ($row = $req->fetch(PDO::FETCH_ASSOC)) {
            $applied[(string) $row['migration']] = (string) $row['checksum'];
        }
        return $applied;
    }

    /**
     * A migration that needs a table upstream has dropped (InventoryMigrations::REPLACED_WHEN_TABLE_MISSING) is not run where that table is
     * missing: a later migration of the list creates what it would have created.
     */
    private function isReplaced(string $migration): bool
    {
        $table = InventoryMigrations::REPLACED_WHEN_TABLE_MISSING[$migration] ?? null;
        if ($table === null) {
            return false;
        }
        $req = $this->Db->prepare('SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t');
        $req->bindValue(':t', $table);
        $this->Db->execute($req);
        return (int) $req->fetchColumn() === 0;
    }

    private function recordAppliedWithoutRunning(string $migration, string $checksum): void
    {
        $req = $this->Db->prepare(
            'INSERT INTO custom_schema_migrations (migration, checksum) VALUES (:migration, :checksum)',
        );
        $req->bindValue(':migration', $migration);
        $req->bindValue(':checksum', $checksum);
        $this->Db->execute($req);
    }
}
