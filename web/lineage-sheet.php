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

use function array_map;
use function array_slice;
use function array_values;
use function count;
use function file_get_contents;
use function hash_equals;
use function header;
use function http_response_code;
use function in_array;
use function is_array;
use function is_string;
use function json_decode;
use function json_encode;
use function mb_strtolower;
use function preg_match;
use function preg_replace;
use function sprintf;
use function trim;

/**
 * Lineage from a sheet: a table of names (an entry and what it comes from) becomes parent links between entries that already exist.
 *
 * POST {mode: preview|apply, rows: [{child: <name>, parents: [<name>...]}], role?, category?}
 *   A name is the title of an entry (case and extra spaces do not matter), or "#<id>" to name one exactly. With `category` only the entries of
 *   that module are looked at. A name that matches nothing is "unresolved / not-found", one that matches several readable entries is
 *   "unresolved / ambiguous" (with the candidates, so the sheet can say "#<id>"), and neither is guessed. Entries the requester cannot read do not
 *   count as matches, so a name never confirms that a hidden entry exists.
 *   The pairs that are found go through the same checks and the same transaction as lineage-bulk.php (lineageBulkRun): new, role, exists, blocked
 *   (self, loop, cannot-edit, parent-hidden, gone). A preview rolls everything back. Links the sheet does not name are never touched.
 * The answer has one result per (child, parent) pair of the sheet, in the order of the sheet, and the undo list for lineage-bulk.php (mode undo).
 */
require_once __DIR__ . '/app/init.inc.php';
require_once __DIR__ . '/lineage-graph.inc.php';
require_once __DIR__ . '/lineage-bulk.inc.php';

const SHEET_MAX_ROWS = 500;
const SHEET_MAX_PARENTS = 10;
const SHEET_MAX_PAIRS = 1500;

header('Content-Type: application/json; charset=utf-8');

function sheetRespond(int $status, array $body): never
{
    http_response_code($status);
    echo json_encode($body);
    exit;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    sheetRespond(405, array('error' => 'POST only.'));
}
if (!hash_equals((string) $App->Session->get('csrf'), (string) ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? ''))) {
    sheetRespond(403, array('error' => 'Invalid token.'));
}
$payload = json_decode((string) file_get_contents('php://input'), true);
if (!is_array($payload) || !in_array((string) ($payload['mode'] ?? ''), array('preview', 'apply'), true)) {
    sheetRespond(400, array('error' => 'Invalid request.'));
}
$mode = (string) $payload['mode'];
$role = lineageRole($payload['role'] ?? null);
if (isset($payload['role']) && $payload['role'] !== '' && $role === null) {
    sheetRespond(400, array('error' => 'Invalid role.'));
}
$category = (int) ($payload['category'] ?? 0);
$rows = is_array($payload['rows'] ?? null) ? $payload['rows'] : array();
if ($rows === []) {
    sheetRespond(400, array('error' => 'The sheet is empty.'));
}
if (count($rows) > SHEET_MAX_ROWS) {
    sheetRespond(400, array('error' => sprintf('At most %d rows at a time.', SHEET_MAX_ROWS)));
}

$pdo = Db::getConnection();

/** what a name stands for: {ids: readable matches, titles: id => title} */
$resolve = static function (string $name) use ($App, $pdo, $category): array {
    static $cache = array();
    $key = $category . '|' . $name;
    if (isset($cache[$key])) {
        return $cache[$key];
    }
    $candidates = array();
    if (preg_match('/^#(\d+)$/', $name, $m) === 1) {
        $candidates[] = (int) $m[1];
    } elseif ($name !== '') {
        $req = $pdo->prepare('SELECT id FROM inventory WHERE TRIM(REGEXP_REPLACE(LOWER(title), \'[[:space:]]+\', \' \')) = :title AND state != 3' . ($category > 0 ? ' AND category = :category' : '') . ' LIMIT 25');
        $req->bindValue(':title', mb_strtolower($name));
        if ($category > 0) {
            $req->bindValue(':category', $category, PDO::PARAM_INT);
        }
        $pdo->execute($req);
        $candidates = array_map('intval', $req->fetchAll(PDO::FETCH_COLUMN));
    }
    $found = array();
    foreach ($candidates as $id) {
        try {
            $data = new Inventory($App->Users, $id)->readOne();
            $found[$id] = array('title' => (string) ($data['title'] ?? ''), 'module' => (string) ($data['category_title'] ?? ''));
        } catch (Throwable) {
            // not readable (or gone): not a match
        }
    }
    return $cache[$key] = $found;
};
$clean = static fn(mixed $v): string => is_string($v) ? trim((string) preg_replace('/\s+/u', ' ', $v)) : '';

// the pairs of the sheet, in order; each is resolved or says why not
$slots = array();
$pairs = array();
foreach ($rows as $row) {
    $childName = $clean(is_array($row) ? ($row['child'] ?? '') : '');
    $parents = is_array($row) && is_array($row['parents'] ?? null) ? array_slice($row['parents'], 0, SHEET_MAX_PARENTS) : array();
    foreach ($parents as $parentName) {
        $parentName = $clean($parentName);
        if ($childName === '' || $parentName === '') {
            continue;
        }
        if (count($slots) >= SHEET_MAX_PAIRS) {
            sheetRespond(400, array('error' => sprintf('At most %d links at a time.', SHEET_MAX_PAIRS)));
        }
        $slot = array('childName' => $childName, 'parentName' => $parentName);
        $problem = null;
        foreach (array('child' => $childName, 'parent' => $parentName) as $side => $name) {
            $match = $resolve($name);
            if (count($match) === 1) {
                $slot[$side] = array_values(array_map('intval', array_keys($match)))[0];
            } elseif ($match === []) {
                $problem ??= array('reason' => 'not-found', 'side' => $side);
            } else {
                $problem ??= array('reason' => 'ambiguous', 'side' => $side, 'candidates' => array_map(
                    static fn(int $id, array $c): string => '#' . $id . ($c['module'] !== '' ? ' (' . $c['module'] . ')' : ''),
                    array_keys($match),
                    array_values($match),
                ));
            }
        }
        if ($problem !== null) {
            $slots[] = $slot + array('state' => 'unresolved') + $problem;
            continue;
        }
        $slots[] = $slot + array('pair' => count($pairs));
        $pairs[] = array('op' => 'add', 'child' => $slot['child'], 'parent' => $slot['parent'], 'role' => $role);
    }
}
if ($slots === []) {
    sheetRespond(400, array('error' => 'No row has both a name and a parent.'));
}

$out = array('results' => array(), 'undo' => array(), 'counts' => array());
if ($pairs !== []) {
    try {
        $out = lineageBulkRun($App, $pdo, $pairs, $mode);
    } catch (Throwable $e) {
        sheetRespond(500, array('error' => 'Nothing was changed: ' . $e->getMessage()));
    }
}
$results = array();
$counts = array();
foreach ($slots as $slot) {
    if (isset($slot['pair'])) {
        $r = $out['results'][$slot['pair']];
        $r['childName'] = $slot['childName'];
        $r['parentName'] = $slot['parentName'];
    } else {
        unset($slot['child'], $slot['parent']);
        $r = $slot;
    }
    $counts[$r['state']] = ($counts[$r['state']] ?? 0) + 1;
    $results[] = $r;
}
sheetRespond(200, array('ok' => true, 'mode' => $mode, 'results' => $results, 'counts' => $counts, 'undo' => $out['undo']));
