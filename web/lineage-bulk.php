<?php

/**
 * @author Nicolas CARPi <nico-git@deltablot.email>
 * @copyright 2025 Nicolas CARPi
 * @see https://www.elabftw.net Official website
 * @license AGPL-3.0
 * @package elabftw
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use Elabftw\Enums\AccessType;
use Elabftw\Models\Changelog;
use Elabftw\Models\Inventory;
use Elabftw\Params\ContentParams;
use PDO;
use Throwable;

use function array_map;
use function array_slice;
use function array_unique;
use function array_values;
use function count;
use function file_get_contents;
use function hash_equals;
use function header;
use function http_response_code;
use function in_array;
use function is_array;
use function json_decode;
use function json_encode;
use function sprintf;

/**
 * Lineage links of the Database for a whole selection at once (the "With selected" bar of the list).
 *
 * POST {mode: preview|apply|undo, action: add-parent|add-daughter|remove-parent|remove-daughter, ids: [<selected>], other: <the one parent or daughter>, role?}
 *   add-parent       every selected entry gets `other` as a parent (role optional, "derived" when the link is new and none is given)
 *   add-daughter     `other` gets every selected entry as a parent
 *   remove-parent    `other` is taken away as a parent of every selected entry
 *   remove-daughter  every selected entry is taken away as a parent of `other`
 * POST {mode: undo, pairs: [{op: add|remove, child, parent, role?}]} applies the inverse a previous apply gave back.
 *
 * Preview and apply run the same code; a preview rolls everything back, so what it shows is what apply does, a loop made by two links of the same
 * batch included. Links not named are never touched. Each pair is answered with a state:
 *   new, role (the link exists, its role changes), exists, remove, not-linked, or blocked with a reason (self, loop, cannot-edit, parent-hidden, gone).
 * The same rules as lineage.php: the daughter must be editable, an added parent must be readable, no entry comes from its own descendant, and an entry the
 * requester cannot read has no title ("Item you cannot read").
 */
require_once __DIR__ . '/app/init.inc.php';
require_once __DIR__ . '/lineage-graph.inc.php';
require_once __DIR__ . '/lineage-bulk.inc.php';

const BULK_MAX_IDS = 200;

header('Content-Type: application/json; charset=utf-8');

function bulkRespond(int $status, array $body): never
{
    http_response_code($status);
    echo json_encode($body);
    exit;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    bulkRespond(405, array('error' => 'POST only.'));
}
if (!hash_equals((string) $App->Session->get('csrf'), (string) ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? ''))) {
    bulkRespond(403, array('error' => 'Invalid token.'));
}
$payload = json_decode((string) file_get_contents('php://input'), true);
if (!is_array($payload)) {
    bulkRespond(400, array('error' => 'Invalid request.'));
}
$mode = (string) ($payload['mode'] ?? '');
if (!in_array($mode, array('preview', 'apply', 'undo'), true)) {
    bulkRespond(400, array('error' => 'Invalid mode.'));
}

$pdo = Db::getConnection();

// the pairs: what the request says as {op, child, parent, role}
$pairs = array();
if ($mode === 'undo') {
    foreach (is_array($payload['pairs'] ?? null) ? array_slice($payload['pairs'], 0, 2 * BULK_MAX_IDS * 2) : array() as $p) {
        $op = (string) ($p['op'] ?? '');
        if (!is_array($p) || !in_array($op, array('add', 'remove'), true) || (int) ($p['child'] ?? 0) <= 0 || (int) ($p['parent'] ?? 0) <= 0) {
            bulkRespond(400, array('error' => 'Invalid pairs.'));
        }
        $pairs[] = array('op' => $op, 'child' => (int) $p['child'], 'parent' => (int) $p['parent'], 'role' => lineageRole($p['role'] ?? null));
    }
} else {
    $action = (string) ($payload['action'] ?? '');
    $ids = array_values(array_unique(array_map('intval', is_array($payload['ids'] ?? null) ? $payload['ids'] : array())));
    $ids = array_values(array_filter($ids, static fn(int $i): bool => $i > 0));
    $other = (int) ($payload['other'] ?? 0);
    $role = lineageRole($payload['role'] ?? null);
    if (!in_array($action, array('add-parent', 'add-daughter', 'remove-parent', 'remove-daughter'), true) || $other <= 0 || $ids === []
        || (isset($payload['role']) && $payload['role'] !== '' && $role === null)) {
        bulkRespond(400, array('error' => 'Invalid request.'));
    }
    if (count($ids) > BULK_MAX_IDS) {
        bulkRespond(400, array('error' => sprintf('At most %d entries at a time.', BULK_MAX_IDS)));
    }
    $op = str_starts_with($action, 'add') ? 'add' : 'remove';
    foreach ($ids as $id) {
        $pairs[] = str_ends_with($action, 'parent')
            ? array('op' => $op, 'child' => $id, 'parent' => $other, 'role' => $role)
            : array('op' => $op, 'child' => $other, 'parent' => $id, 'role' => $role);
    }
}
if ($pairs === []) {
    bulkRespond(400, array('error' => 'Nothing to do.'));
}

try {
    $out = lineageBulkRun($App, $pdo, $pairs, $mode);
} catch (Throwable $e) {
    bulkRespond(500, array('error' => 'Nothing was changed: ' . $e->getMessage()));
}
bulkRespond(200, array('ok' => true, 'mode' => $mode, 'results' => $out['results'], 'counts' => $out['counts'], 'undo' => $out['undo']));
