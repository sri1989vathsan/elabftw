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
use Elabftw\Exceptions\ForbiddenException;
use Elabftw\Models\Changelog;
use Elabftw\Models\Inventory;
use Elabftw\Params\ContentParams;
use PDO;
use Throwable;

use function array_map;
use function array_unique;
use function array_values;
use function array_unshift;
use function trim;
use function implode;
use function mb_substr;
use function strip_tags;
use function preg_replace;
use function preg_match;
use function usort;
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
 * The lineage of the entries of the database: parents (what an entry was made from) and daughters (what was made from it).
 * A link from an entry to another one in inventory2inventory means "the first one comes from the second one"; the role the parent
 * plays (backbone, insert, primers, template, derived, other) is in lineage_link_roles, no row there means "derived". The logic that
 * needs no database (roles, loops, generations) is in lineage-graph.inc.php.
 *
 * GET ?entry=<id> gives the parents, the daughters, the family (a few generations, for the graph) and all the descendants as a list with their
 * generation. An entry that is gone is state "removed" and one the requester cannot read is state "hidden" (no title, nothing behind it).
 * GET ?details=<id> gives the type, the places and the notes of one readable entry.
 * POST {action: add|remove, entry: <daughter>, parent: <parent>, role?: <role>, note?} adds or removes a link (add with a role on an existing
 * link changes the role), the daughter must be editable.
 */
require_once __DIR__ . '/app/init.inc.php';
require_once __DIR__ . '/lineage-graph.inc.php';
require_once __DIR__ . '/lineage-entity.inc.php';

const GENERATIONS = 2;
const MAX_NODES = 40;
const LIST_GENERATIONS = 10;
const LIST_MAX = 100;

header('Content-Type: application/json; charset=utf-8');

// the kind of entries: the Database (default), "experiments" or "items" (resources); the same on GET and on POST (?kind=)
$kind = lineageKind($_GET['kind'] ?? null);
if ($kind === null) {
    http_response_code(400);
    echo json_encode(array('error' => 'Invalid kind.'));
    exit;
}
lineageKindNow($kind);

function respond(int $status, array $body): never
{
    http_response_code($status);
    echo json_encode($body);
    exit;
}

/**
 * @return array<int, int>
 */
function neighbours(Db $db, int $id, bool $up): array
{
    if (lineageKindNow() !== 'inventory') {
        // experiments and resources: the explicit links of lineage_entity_links, of this kind only
        $req = $db->prepare($up
            ? 'SELECT parent_id FROM lineage_entity_links WHERE kind = :kind AND child_id = :id'
            : 'SELECT child_id FROM lineage_entity_links WHERE kind = :kind AND parent_id = :id');
        $req->bindValue(':kind', lineageKindNow());
        $req->bindValue(':id', $id, PDO::PARAM_INT);
        $db->execute($req);
        return array_map('intval', $req->fetchAll(PDO::FETCH_COLUMN));
    }
    $sql = $up
        ? 'SELECT link_id AS other FROM inventory2inventory WHERE item_id = :id'
        : 'SELECT item_id AS other FROM inventory2inventory WHERE link_id = :id';
    $req = $db->prepare($sql);
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $db->execute($req);
    return array_map('intval', $req->fetchAll(PDO::FETCH_COLUMN));
}

/**
 * The entry as shown in the lineage, null when it cannot be read by the requester
 *
 * @return array{id: int, title: string, category: string, color: string, canWrite: bool, state: string}|null
 */
function describe(App $App, int $id): ?array
{
    if (lineageKindNow() !== 'inventory') {
        $node = lineageEntityNode(Db::getConnection(), $App, lineageKindNow(), $id);
        return $node['state'] === 'ok' ? $node : null;
    }
    try {
        $Entry = new Inventory($App->Users, $id);
        $data = $Entry->readOne();
    } catch (Throwable) {
        return null;
    }
    $canWrite = false;
    try {
        $Entry->canOrExplode(AccessType::Write);
        $canWrite = !$Entry->isReadOnly;
    } catch (Throwable) {
        $canWrite = false;
    }
    return array(
        'id' => $id,
        'title' => (string) ($data['title'] ?? ''),
        'category' => (string) ($data['category_title'] ?? ''),
        'color' => (string) ($data['category_color'] ?? ''),
        'canWrite' => $canWrite,
        'state' => 'ok',
    );
}

/**
 * The entry as a box of the graph: readable (state ok), gone (a deleted entry or a link to nothing: "removed") or not readable by the requester
 * ("hidden": no title, so nothing leaks). Asked once per entry.
 *
 * @return array{id: int, title: string, category: string, color: string, canWrite: bool, state: string}
 */
function classify(Db $db, App $App, int $id): array
{
    static $cache = array();
    if (isset($cache[$id])) {
        return $cache[$id];
    }
    if (lineageKindNow() !== 'inventory') {
        return $cache[$id] = lineageEntityNode($db, $App, lineageKindNow(), $id);
    }
    $req = $db->prepare('SELECT state FROM inventory WHERE id = :id');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $db->execute($req);
    $state = $req->fetchColumn();
    $node = array('id' => $id, 'title' => 'Removed item', 'category' => '', 'color' => '', 'canWrite' => false, 'state' => 'removed');
    if ($state !== false && (int) $state !== 3) {
        $node = describe($App, $id) ?? array('id' => $id, 'title' => 'Item you cannot read', 'category' => '', 'color' => '', 'canWrite' => false, 'state' => 'hidden');
    }
    return $cache[$id] = $node;
}

/**
 * The places and the notes of a readable entry
 *
 * @return array<string, mixed>
 */
function details(Db $db, App $App, int $id): array
{
    if (lineageKindNow() !== 'inventory') {
        $node = lineageEntityNode($db, $App, lineageKindNow(), $id);
        if ($node['state'] !== 'ok') {
            throw new ForbiddenException();
        }
        return lineageEntityDetails($db, lineageKindNow(), $node);
    }
    $Entry = new Inventory($App->Users, $id);
    $data = $Entry->readOne();
    $req = $db->prepare('SELECT storage_id, position, comment FROM containers2inventory WHERE item_id = :id ORDER BY is_primary DESC, id LIMIT 5');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $db->execute($req);
    $places = array();
    $units = null;
    foreach ($req->fetchAll() as $row) {
        if ($units === null) {
            $all = $db->prepare('SELECT id, name, parent_id FROM storage_units');
            $db->execute($all);
            $units = array();
            foreach ($all->fetchAll() as $unit) {
                $units[(int) $unit['id']] = $unit;
            }
        }
        $parts = array();
        $current = (int) $row['storage_id'];
        for ($i = 0; $i < 20 && isset($units[$current]); $i++) {
            array_unshift($parts, (string) $units[$current]['name']);
            $current = (int) ($units[$current]['parent_id'] ?? 0);
        }
        $place = implode(' > ', $parts) . (($row['position'] ?? '') !== '' ? ' (' . $row['position'] . ')' : '');
        if ($place !== '') {
            $places[] = $place;
        }
    }
    // the notes: a field called Notes / Comment of the entry when it has one, else the start of its text
    $notes = '';
    $metadata = json_decode((string) ($data['metadata'] ?? ''), true);
    foreach (is_array($metadata) && is_array($metadata['extra_fields'] ?? null) ? $metadata['extra_fields'] : array() as $name => $field) {
        if (is_array($field) && preg_match('/^(notes?|comments?|remarks?)$/i', (string) $name) === 1 && trim((string) ($field['value'] ?? '')) !== '') {
            $notes = trim((string) $field['value']);
            break;
        }
    }
    if ($notes === '') {
        $notes = trim((string) preg_replace('/\s+/', ' ', strip_tags((string) ($data['body'] ?? ''))));
    }
    return array(
        'id' => $id,
        'title' => (string) ($data['title'] ?? ''),
        'type' => (string) ($data['category_title'] ?? ''),
        'places' => $places,
        'notes' => mb_substr($notes, 0, 300),
    );
}

$pdo = Db::getConnection();

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
    if (!hash_equals((string) $App->Session->get('csrf'), (string) ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? ''))) {
        respond(403, array('error' => 'Invalid token.'));
    }
    $payload = json_decode((string) file_get_contents('php://input'), true);
    if (!is_array($payload)) {
        respond(400, array('error' => 'Invalid request.'));
    }
    $child = (int) ($payload['entry'] ?? 0);
    $parent = (int) ($payload['parent'] ?? 0);
    $action = (string) ($payload['action'] ?? '');
    // roles are for the Database (backbone, insert...); experiments and resources have plain "derived from" links
    $role = $kind === 'inventory' ? lineageRole($payload['role'] ?? null) : null;
    if ($child <= 0 || $parent <= 0 || $child === $parent || !in_array($action, array('add', 'remove'), true)
        || ($kind === 'inventory' && isset($payload['role']) && $payload['role'] !== '' && $role === null)) {
        respond(400, array('error' => 'Invalid link.'));
    }
    try {
        $Child = lineageModel($kind, $App->Users, $child);
        $Child->readOne();
        $Child->canOrExplode(AccessType::Write);
        // a parent is read to be added; to remove one it may be gone or unreadable (a link to a removed entry has to be removable)
        if ($action === 'add') {
            if ($kind === 'inventory') {
                new Inventory($App->Users, $parent)->readOne();
            } elseif (lineageEntityNode($pdo, $App, $kind, $parent)['state'] !== 'ok') {
                // same kind only: the id is looked up in the table of this kind
                throw new ForbiddenException();
            }
        }
        // a locked experiment or resource keeps its links
        if ($kind !== 'inventory' && $Child->isReadOnly) {
            throw new ForbiddenException();
        }
    } catch (Throwable) {
        respond(403, array('error' => 'You cannot edit this entry.'));
    }
    if ($action === 'add') {
        // an entry cannot come from itself or from its own descendant
        if (lineageWouldCycle(static fn(int $id): array => neighbours($pdo, $id, false), $child, $parent)) {
            respond(422, array('error' => 'This would make an entry come from its own descendant.'));
        }
        $exists = $pdo->prepare($kind === 'inventory'
            ? 'SELECT COUNT(*) FROM inventory2inventory WHERE item_id = :child AND link_id = :parent'
            : 'SELECT COUNT(*) FROM lineage_entity_links WHERE kind = :kind AND child_id = :child AND parent_id = :parent');
        if ($kind !== 'inventory') {
            $exists->bindValue(':kind', $kind);
        }
        $exists->bindValue(':child', $child, PDO::PARAM_INT);
        $exists->bindValue(':parent', $parent, PDO::PARAM_INT);
        $pdo->execute($exists);
        $isNew = (int) $exists->fetchColumn() === 0;
        $req = $pdo->prepare($kind === 'inventory'
            ? 'INSERT IGNORE INTO inventory2inventory (item_id, link_id) VALUES (:child, :parent)'
            : 'INSERT IGNORE INTO lineage_entity_links (kind, child_id, parent_id, created_by) VALUES (:kind, :child, :parent, :user)');
    } else {
        $req = $pdo->prepare($kind === 'inventory'
            ? 'DELETE FROM inventory2inventory WHERE item_id = :child AND link_id = :parent'
            : 'DELETE FROM lineage_entity_links WHERE kind = :kind AND child_id = :child AND parent_id = :parent');
    }
    if ($kind !== 'inventory') {
        $req->bindValue(':kind', $kind);
        if ($action === 'add') {
            $req->bindValue(':user', (int) $App->Users->userData['userid'], PDO::PARAM_INT);
        }
    }
    $req->bindValue(':child', $child, PDO::PARAM_INT);
    $req->bindValue(':parent', $parent, PDO::PARAM_INT);
    $pdo->execute($req);
    // the role: a new link starts clean (no row left from an older one), a given role is written (or cleared for "derived"), no role leaves it as it was
    if ($kind === 'inventory' && ($action === 'remove' || ($isNew ?? false) || $role !== null)) {
        $clear = $pdo->prepare('DELETE FROM lineage_link_roles WHERE child_id = :child AND parent_id = :parent');
        $clear->bindValue(':child', $child, PDO::PARAM_INT);
        $clear->bindValue(':parent', $parent, PDO::PARAM_INT);
        $pdo->execute($clear);
        if ($action === 'add' && $role !== null && $role !== LINEAGE_DEFAULT_ROLE) {
            $write = $pdo->prepare('INSERT INTO lineage_link_roles (child_id, parent_id, role) VALUES (:child, :parent, :role)');
            $write->bindValue(':child', $child, PDO::PARAM_INT);
            $write->bindValue(':parent', $parent, PDO::PARAM_INT);
            $write->bindValue(':role', $role);
            $pdo->execute($write);
        }
    }
    $Child->touch();
    new Changelog($Child)->create(new ContentParams(
        'lineage',
        sprintf($action === 'add' ? 'Parent #%d added' : 'Parent #%d removed', $parent)
            . ($action === 'add' && $role !== null ? ' as ' . $role : '')
            . (($note = trim((string) ($payload['note'] ?? ''))) !== '' ? ' (' . mb_substr($note, 0, 100) . ')' : ''),
    ));
    respond(200, array('ok' => true, 'role' => $role));
}

if (isset($_GET['details'])) {
    try {
        respond(200, details($pdo, $App, (int) $_GET['details']));
    } catch (Throwable) {
        respond(403, array('error' => 'You cannot open this entry.'));
    }
}

$entryId = (int) ($_GET['entry'] ?? 0);
$entry = $entryId > 0 ? describe($App, $entryId) : null;
if ($entry === null) {
    respond(403, array('error' => 'You cannot open this entry.'));
}

// the family: ancestors upwards and descendants downwards, a few generations, as nodes and links. Only a readable entry is followed further:
// behind an entry that is removed or that the requester cannot read nothing is shown.
$nodes = array($entryId => $entry);
$links = array();
$collect = static function (bool $up) use ($pdo, $App, $entryId, &$nodes, &$links): void {
    $level = array($entryId);
    for ($generation = 1; $generation <= GENERATIONS && $level !== array(); $generation++) {
        $next = array();
        foreach ($level as $id) {
            foreach (neighbours($pdo, $id, $up) as $other) {
                if (count($nodes) >= MAX_NODES && !isset($nodes[$other])) {
                    continue;
                }
                if (!isset($nodes[$other])) {
                    $nodes[$other] = classify($pdo, $App, $other);
                    if ($nodes[$other]['state'] === 'ok') {
                        $next[] = $other;
                    }
                }
                // a link goes from the daughter to the parent
                $links[$up ? $id . '-' . $other : $other . '-' . $id] = $up ? array($id, $other) : array($other, $id);
            }
        }
        $level = array_values(array_unique($next));
    }
};
$collect(true);
$collect(false);

// the role of every link of the graph, "derived" where nothing was written
$roles = array();
$children = array_values(array_unique(array_map(static fn(array $link): int => $link[0], $links)));
if ($children !== array() && $kind === 'inventory') {
    $req = $pdo->prepare('SELECT child_id, parent_id, role FROM lineage_link_roles WHERE child_id IN (' . implode(',', array_map('intval', $children)) . ')');
    $pdo->execute($req);
    foreach ($req->fetchAll() as $row) {
        $roles[(int) $row['child_id'] . '-' . (int) $row['parent_id']] = (string) $row['role'];
    }
}
$linkRoles = array();
foreach ($links as $key => $link) {
    $linkRoles[$key] = lineageRole($roles[$key] ?? null) ?? LINEAGE_DEFAULT_ROLE;
}

$parents = array();
foreach (neighbours($pdo, $entryId, true) as $id) {
    if (isset($nodes[$id])) {
        $parents[] = $nodes[$id] + array('role' => $linkRoles[$entryId . '-' . $id] ?? LINEAGE_DEFAULT_ROLE);
    }
}
$daughters = array();
foreach (neighbours($pdo, $entryId, false) as $id) {
    if (isset($nodes[$id])) {
        $daughters[] = $nodes[$id] + array('role' => $linkRoles[$id . '-' . $entryId] ?? LINEAGE_DEFAULT_ROLE);
    }
}

// all the descendants as a flat list with their generation
$reach = lineageReach(
    static fn(int $id): array => $id === $entryId || classify($pdo, $App, $id)['state'] === 'ok' ? neighbours($pdo, $id, false) : array(),
    $entryId,
    LIST_GENERATIONS,
    LIST_MAX,
);
$descendants = array();
foreach ($reach['depths'] as $id => $depth) {
    $node = classify($pdo, $App, $id);
    $descendants[] = array('id' => $id, 'title' => $node['title'], 'category' => $node['category'], 'color' => $node['color'], 'state' => $node['state'], 'depth' => $depth);
}
usort($descendants, static fn(array $a, array $b): int => $a['depth'] <=> $b['depth'] ?: $a['id'] <=> $b['id']);

respond(200, array(
    'entry' => $entry,
    'parents' => $parents,
    'daughters' => $daughters,
    'nodes' => array_values($nodes),
    'links' => array_values($links),
    'roles' => $linkRoles,
    'descendants' => $descendants,
    'descendantsTruncated' => $reach['truncated'],
));
