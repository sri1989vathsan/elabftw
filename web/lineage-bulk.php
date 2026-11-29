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

/** @return array<int, int> the daughters of an entry */
$daughters = static function (int $id) use ($pdo): array {
    $req = $pdo->prepare('SELECT item_id FROM inventory2inventory WHERE link_id = :id');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $pdo->execute($req);
    return array_map('intval', $req->fetchAll(PDO::FETCH_COLUMN));
};

/** the entry as the requester may see it: title (or the generic words), whether it is gone, whether it is editable */
$describe = static function (int $id) use ($App, $pdo): array {
    static $cache = array();
    if (isset($cache[$id])) {
        return $cache[$id];
    }
    $req = $pdo->prepare('SELECT state FROM inventory WHERE id = :id');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $pdo->execute($req);
    $state = $req->fetchColumn();
    if ($state === false || (int) $state === 3) {
        return $cache[$id] = array('title' => 'Removed item', 'state' => 'gone', 'canWrite' => false);
    }
    try {
        $Entry = new Inventory($App->Users, $id);
        $data = $Entry->readOne();
    } catch (Throwable) {
        return $cache[$id] = array('title' => 'Item you cannot read', 'state' => 'hidden', 'canWrite' => false);
    }
    $canWrite = false;
    try {
        $Entry->canOrExplode(AccessType::Write);
        $canWrite = !$Entry->isReadOnly;
    } catch (Throwable) {
        $canWrite = false;
    }
    return $cache[$id] = array('title' => (string) ($data['title'] ?? ''), 'state' => 'ok', 'canWrite' => $canWrite);
};

/** the role of a link now, null when there is no link */
$currentRole = static function (int $child, int $parent) use ($pdo): ?string {
    $req = $pdo->prepare('SELECT COUNT(*) FROM inventory2inventory WHERE item_id = :child AND link_id = :parent');
    $req->bindValue(':child', $child, PDO::PARAM_INT);
    $req->bindValue(':parent', $parent, PDO::PARAM_INT);
    $pdo->execute($req);
    if ((int) $req->fetchColumn() === 0) {
        return null;
    }
    $req = $pdo->prepare('SELECT role FROM lineage_link_roles WHERE child_id = :child AND parent_id = :parent');
    $req->bindValue(':child', $child, PDO::PARAM_INT);
    $req->bindValue(':parent', $parent, PDO::PARAM_INT);
    $pdo->execute($req);
    $role = $req->fetchColumn();
    return $role === false ? LINEAGE_DEFAULT_ROLE : (string) $role;
};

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

$results = array();
$undo = array();
$touched = array();
$pdo->beginTransaction();
try {
    foreach ($pairs as $pair) {
        $child = $pair['child'];
        $parent = $pair['parent'];
        $row = array(
            'child' => $child,
            'parent' => $parent,
            'childTitle' => $describe($child)['title'],
            'parentTitle' => $describe($parent)['title'],
            'state' => '',
        );
        $now = $currentRole($child, $parent);
        if ($child === $parent) {
            $row['state'] = 'blocked';
            $row['reason'] = 'self';
        } elseif ($pair['op'] === 'add' && ($describe($parent)['state'] === 'gone' || $describe($child)['state'] === 'gone')) {
            $row['state'] = 'blocked';
            $row['reason'] = 'gone';
        } elseif ($describe($child)['state'] !== 'ok' || !$describe($child)['canWrite']) {
            $row['state'] = 'blocked';
            $row['reason'] = 'cannot-edit';
        } elseif ($pair['op'] === 'add' && $describe($parent)['state'] !== 'ok') {
            $row['state'] = 'blocked';
            $row['reason'] = 'parent-hidden';
        } elseif ($pair['op'] === 'add') {
            if ($now === null && lineageWouldCycle($daughters, $child, $parent)) {
                $row['state'] = 'blocked';
                $row['reason'] = 'loop';
            } elseif ($now === null) {
                $row['state'] = 'new';
            } elseif ($pair['role'] !== null && $pair['role'] !== $now) {
                $row['state'] = 'role';
                $row['from'] = $now;
            } else {
                $row['state'] = 'exists';
            }
            $row['role'] = $pair['role'] ?? ($now ?? LINEAGE_DEFAULT_ROLE);
        } else {
            $row['state'] = $now === null ? 'not-linked' : 'remove';
            if ($now !== null) {
                $row['role'] = $now;
            }
        }
        if (in_array($row['state'], array('new', 'role', 'remove'), true)) {
            if ($row['state'] === 'new') {
                $req = $pdo->prepare('INSERT IGNORE INTO inventory2inventory (item_id, link_id) VALUES (:child, :parent)');
                $req->bindValue(':child', $child, PDO::PARAM_INT);
                $req->bindValue(':parent', $parent, PDO::PARAM_INT);
                $pdo->execute($req);
            } elseif ($row['state'] === 'remove') {
                $req = $pdo->prepare('DELETE FROM inventory2inventory WHERE item_id = :child AND link_id = :parent');
                $req->bindValue(':child', $child, PDO::PARAM_INT);
                $req->bindValue(':parent', $parent, PDO::PARAM_INT);
                $pdo->execute($req);
            }
            // the role row: cleared, then written when it is not the default
            $clear = $pdo->prepare('DELETE FROM lineage_link_roles WHERE child_id = :child AND parent_id = :parent');
            $clear->bindValue(':child', $child, PDO::PARAM_INT);
            $clear->bindValue(':parent', $parent, PDO::PARAM_INT);
            $pdo->execute($clear);
            if ($row['state'] !== 'remove' && $row['role'] !== LINEAGE_DEFAULT_ROLE) {
                $write = $pdo->prepare('INSERT INTO lineage_link_roles (child_id, parent_id, role) VALUES (:child, :parent, :role)');
                $write->bindValue(':child', $child, PDO::PARAM_INT);
                $write->bindValue(':parent', $parent, PDO::PARAM_INT);
                $write->bindValue(':role', $row['role']);
                $pdo->execute($write);
            }
            // the inverse, for the undo button
            $undo[] = $row['state'] === 'new'
                ? array('op' => 'remove', 'child' => $child, 'parent' => $parent)
                : ($row['state'] === 'remove'
                    ? array('op' => 'add', 'child' => $child, 'parent' => $parent, 'role' => $row['role'])
                    : array('op' => 'add', 'child' => $child, 'parent' => $parent, 'role' => $row['from']));
            $touched[$child][] = sprintf(
                $row['state'] === 'remove' ? 'Parent #%d removed' : ($row['state'] === 'role' ? 'Parent #%d role set to %s' : 'Parent #%d added as %s'),
                $parent,
                (string) ($row['role'] ?? ''),
            );
        }
        $results[] = $row;
    }
    if ($mode === 'preview') {
        $pdo->rollBack();
    } else {
        foreach ($touched as $childId => $notes) {
            $Child = new Inventory($App->Users, $childId);
            $Child->readOne();
            $Child->touch();
            foreach ($notes as $note) {
                new Changelog($Child)->create(new ContentParams('lineage', $note . ' (bulk)'));
            }
        }
        $pdo->commit();
    }
} catch (Throwable $e) {
    $pdo->rollBack();
    bulkRespond(500, array('error' => 'Nothing was changed: ' . $e->getMessage()));
}

$counts = array();
foreach ($results as $r) {
    $counts[$r['state']] = ($counts[$r['state']] ?? 0) + 1;
}
bulkRespond(200, array(
    'ok' => true,
    'mode' => $mode,
    'results' => $results,
    'counts' => $counts,
    'undo' => $mode === 'preview' ? array() : $undo,
));
