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

use function in_array;
use function sprintf;

/**
 * The work of lineage-bulk.php and lineage-sheet.php: a list of pairs {op: add|remove, child, parent, role} is checked and applied in one transaction
 * (rolled back for a preview), each pair answered with a state. See lineage-bulk.php for the states and the rules.
 *
 * @param array<int, array{op: string, child: int, parent: int, role: ?string}> $pairs
 * @return array{results: array<int, array<string, mixed>>, undo: array<int, array<string, mixed>>, counts: array<string, int>}
 */
function lineageBulkRun(App $App, Db $pdo, array $pairs, string $mode): array
{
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
        throw $e;
    }

    $counts = array();
    foreach ($results as $r) {
        $counts[$r['state']] = ($counts[$r['state']] ?? 0) + 1;
    }
    return array('results' => $results, 'undo' => $mode === 'preview' ? array() : $undo, 'counts' => $counts);
}
