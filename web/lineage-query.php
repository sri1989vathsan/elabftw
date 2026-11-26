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

use Elabftw\Models\Inventory;
use PDO;
use Throwable;

use function header;
use function http_response_code;
use function json_encode;

/**
 * The lineage query of the Lineage tab (the logic is LineageQuery in lineage-query.inc.php, no database in it).
 *
 * GET ?entry=<id>&direction=ancestors|descendants[&depth=10 (at most 25)][&module=<id>][&role=<role>][&text=...][&from=YYYY-MM-DD][&to=YYYY-MM-DD][&leaves=1]
 * gives {rows: [{id, title, module, depth, role, path: [{id, title}]}], hidden, removed, truncated, depth}: the entries reached, at most 2000.
 * An entry that is removed or that the requester cannot read is counted (hidden, removed), never named.
 * GET ?modules=1 gives the modules to choose from.
 */
require_once __DIR__ . '/app/init.inc.php';
require_once __DIR__ . '/lineage-graph.inc.php';
require_once __DIR__ . '/lineage-query.inc.php';

header('Content-Type: application/json; charset=utf-8');

function respond(int $status, array $body): never
{
    http_response_code($status);
    echo json_encode($body);
    exit;
}

$pdo = Db::getConnection();

if (isset($_GET['modules'])) {
    $req = $pdo->prepare('SELECT id, title FROM inventory_categories WHERE team = :team AND state = 1 AND (owner IS NULL OR owner = :me) ORDER BY ordering, title');
    $req->bindValue(':team', (int) $App->Users->userData['team'], PDO::PARAM_INT);
    $req->bindValue(':me', (int) $App->Users->userData['userid'], PDO::PARAM_INT);
    $pdo->execute($req);
    respond(200, array('modules' => $req->fetchAll(PDO::FETCH_ASSOC), 'roles' => LINEAGE_ROLES));
}

$start = (int) ($_GET['entry'] ?? 0);
try {
    $Start = new Inventory($App->Users, $start);
    $Start->readOne();
} catch (Throwable) {
    respond(403, array('error' => 'You cannot open this entry.'));
}

$role = lineageRole($_GET['role'] ?? null);
if (($_GET['role'] ?? '') !== '' && $role === null) {
    respond(400, array('error' => 'Unknown role.'));
}
$date = static fn(string $name): string => preg_match('/^\d{4}-\d{2}-\d{2}$/', (string) ($_GET[$name] ?? '')) === 1 ? (string) $_GET[$name] : '';

$links = static function (int $id, bool $up) use ($pdo): array {
    $sql = $up
        ? 'SELECT i.link_id AS other, r.role FROM inventory2inventory AS i LEFT JOIN lineage_link_roles AS r ON r.child_id = i.item_id AND r.parent_id = i.link_id WHERE i.item_id = :id'
        : 'SELECT i.item_id AS other, r.role FROM inventory2inventory AS i LEFT JOIN lineage_link_roles AS r ON r.child_id = i.item_id AND r.parent_id = i.link_id WHERE i.link_id = :id';
    $req = $pdo->prepare($sql);
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $pdo->execute($req);
    $out = array();
    foreach ($req->fetchAll() as $row) {
        $out[] = array('id' => (int) $row['other'], 'role' => $row['role'] !== null ? (string) $row['role'] : null);
    }
    return $out;
};

$describe = static function (int $id) use ($pdo, $App): array {
    static $cache = array();
    if (isset($cache[$id])) {
        return $cache[$id];
    }
    $info = array('state' => 'removed', 'title' => 'Removed item', 'category' => 0, 'module' => '', 'created' => '');
    $req = $pdo->prepare('SELECT state FROM inventory WHERE id = :id');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $pdo->execute($req);
    $state = $req->fetchColumn();
    if ($state !== false && (int) $state !== 3) {
        $info['state'] = 'hidden';
        $info['title'] = 'Item you cannot read';
        try {
            $data = new Inventory($App->Users, $id)->readOne();
            $info = array(
                'state' => 'ok',
                'title' => (string) ($data['title'] ?? ''),
                'category' => (int) ($data['category'] ?? 0),
                'module' => (string) ($data['category_title'] ?? ''),
                'created' => (string) ($data['created_at'] ?? ''),
            );
        } catch (Throwable) {
            // stays hidden
        }
    }
    return $cache[$id] = $info;
};

$result = new LineageQuery($links, $describe)->run($start, ($_GET['direction'] ?? '') === 'ancestors' ? 'ancestors' : 'descendants', array(
    'depth' => (int) ($_GET['depth'] ?? LineageQuery::DEFAULT_DEPTH),
    'module' => (int) ($_GET['module'] ?? 0),
    'role' => $role ?? '',
    'text' => mb_substr((string) ($_GET['text'] ?? ''), 0, 100),
    'from' => $date('from'),
    'to' => $date('to'),
    'leaves' => ($_GET['leaves'] ?? '') === '1',
));
respond(200, $result);
