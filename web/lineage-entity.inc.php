<?php

/**
 * @copyright 2026 eLabFTW contributors
 * @license AGPL-3.0
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use Elabftw\Models\AbstractEntity;
use Elabftw\Models\Experiments;
use Elabftw\Models\Inventory;
use Elabftw\Models\Items;
use Elabftw\Models\Users\Users;
use PDO;

use function array_key_exists;
use function is_array;
use function is_string;
use function mb_substr;
use function preg_replace;
use function strip_tags;
use function trim;

/**
 * Fork-only: what lineage.php needs to give experiments and resources (items of the standard Resources type) a lineage like the entries of the
 * Database. The Database keeps inventory2inventory; experiments and resources use lineage_entity_links (explicit links, same kind only, inv_012).
 * An entry is read here with one light query and the same Permissions class as the model, not with readOne() (that loads the steps, uploads,
 * changelog and comments of every box of the graph; experiments are many and long).
 */

/** kind => the table of the entries, the table of their categories, the page that shows them and the API that searches them */
const LINEAGE_KINDS = array(
    'inventory' => array('table' => 'inventory', 'categories' => 'inventory_categories', 'page' => 'registry.php', 'api' => 'inventory'),
    'experiments' => array('table' => 'experiments', 'categories' => 'experiments_categories', 'page' => 'experiments.php', 'api' => 'experiments'),
    'items' => array('table' => 'items', 'categories' => 'items_categories', 'page' => 'database.php', 'api' => 'items'),
);

/**
 * The kind as written in a request ("" or missing = the Database), null when it is not one of the kinds
 */
function lineageKind(mixed $kind): ?string
{
    $kind = is_string($kind) ? trim($kind) : '';
    if ($kind === '') {
        return 'inventory';
    }
    return array_key_exists($kind, LINEAGE_KINDS) ? $kind : null;
}

/**
 * The kind of this request: set once by lineage.php, read by the helpers that have no kind argument
 */
function lineageKindNow(?string $set = null): string
{
    static $kind = 'inventory';
    if ($set !== null) {
        $kind = $set;
    }
    return $kind;
}

/**
 * The model of an entry of this kind (for the permission check and the changelog of the entry being edited)
 */
function lineageModel(string $kind, Users $Users, int $id): AbstractEntity
{
    return match ($kind) {
        'experiments' => new Experiments($Users, $id),
        'items' => new Items($Users, $id),
        default => new Inventory($Users, $id),
    };
}

/**
 * The entry of experiments or items as a box of the graph: state "ok" (readable), "removed" (deleted, or a link to nothing) or "hidden" (the
 * requester cannot read it: no title, nothing leaks). Archived entries are shown like any other readable one.
 *
 * @return array{id: int, title: string, category: string, color: string, canWrite: bool, state: string}
 */
function lineageEntityNode(Db $db, App $App, string $kind, int $id): array
{
    $removed = array('id' => $id, 'title' => 'Removed item', 'category' => '', 'color' => '', 'canWrite' => false, 'state' => 'removed');
    $table = LINEAGE_KINDS[$kind]['table'];
    $req = $db->prepare('SELECT entity.id, entity.title, entity.state, entity.locked, entity.lockedby, entity.userid, entity.team,
        entity.canread, entity.canwrite, entity.canread_base, entity.canwrite_base, c.title AS category_title, c.color AS category_color
        FROM ' . $table . ' AS entity LEFT JOIN ' . LINEAGE_KINDS[$kind]['categories'] . ' AS c ON c.id = entity.category WHERE entity.id = :id');
    $req->bindValue(':id', $id, PDO::PARAM_INT);
    $db->execute($req);
    $row = $req->fetch(PDO::FETCH_ASSOC);
    if (!is_array($row) || (int) $row['state'] === 3) {
        return $removed;
    }
    $permissions = new Permissions($App->Users, $row)->forEntity();
    if (!$permissions->read) {
        return array('id' => $id, 'title' => 'Item you cannot read', 'category' => '', 'color' => '', 'canWrite' => false, 'state' => 'hidden');
    }
    return array(
        'id' => $id,
        'title' => (string) $row['title'],
        'category' => (string) ($row['category_title'] ?? ''),
        'color' => (string) ($row['category_color'] ?? ''),
        'canWrite' => $permissions->write && (int) ($row['locked'] ?? 0) === 0,
        'state' => 'ok',
    );
}

/**
 * The type and the start of the text of a readable experiment or resource, for the strip under the graph (the caller checked it can be read)
 *
 * @return array<string, mixed>
 */
function lineageEntityDetails(Db $db, string $kind, array $node): array
{
    $req = $db->prepare('SELECT body FROM ' . LINEAGE_KINDS[$kind]['table'] . ' WHERE id = :id');
    $req->bindValue(':id', $node['id'], PDO::PARAM_INT);
    $db->execute($req);
    $body = (string) $req->fetchColumn();
    // only the start of a long text is looked at
    $notes = trim((string) preg_replace('/\s+/', ' ', strip_tags(mb_substr($body, 0, 5000))));
    return array(
        'id' => $node['id'],
        'title' => $node['title'],
        'type' => $node['category'],
        'places' => array(),
        'notes' => mb_substr($notes, 0, 300),
    );
}
