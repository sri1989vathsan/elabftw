<?php
/**
 * Lineage, database branch: the logic that needs no stack (web/lineage-graph.inc.php): the roles, the loop check and the generations of the list of
 * descendants. The database part of lineage.php is covered by lineage-check.js.
 *
 *   docker run --rm -v "$PWD":/w -w /w php:8.4-cli php tests/manual/lineage-logic-check.php
 */
declare(strict_types=1);

namespace {
    require __DIR__ . '/../../web/lineage-graph.inc.php';
    require __DIR__ . '/../../web/lineage-entity.inc.php';

    use function Elabftw\Elabftw\lineageKind;
    use function Elabftw\Elabftw\lineageKindNow;
    use function Elabftw\Elabftw\lineageReach;
    use function Elabftw\Elabftw\lineageRole;
    use function Elabftw\Elabftw\lineageWouldCycle;

    $fail = 0;
    $check = function (string $name, bool $ok, string $detail = '') use (&$fail): void {
        echo ($ok ? 'PASS ' : 'FAIL ') . $name . ($ok || $detail === '' ? '' : " -- $detail") . "\n";
        $fail += $ok ? 0 : 1;
    };

    $check('the six roles are accepted', array_map(fn($r) => lineageRole($r), array('backbone', 'insert', 'primers', 'template', 'derived', 'other')) === array('backbone', 'insert', 'primers', 'template', 'derived', 'other'));
    $check('a role is lower-cased and trimmed', lineageRole('  Backbone ') === 'backbone');
    $check('an unknown role, an empty one and a non-string are refused', lineageRole('mother') === null && lineageRole('') === null && lineageRole(null) === null && lineageRole(3) === null);

    // 1 -> 2 -> 4, 1 -> 3 -> 4, 4 -> 5 (a link goes from the parent to its daughters here)
    $daughters = array(1 => array(2, 3), 2 => array(4), 3 => array(4), 4 => array(5), 5 => array(), 9 => array());
    $down = fn(int $id): array => $daughters[$id] ?? array();
    $reach = lineageReach($down, 1, 10, 100);
    $check('generations: a diamond counts the shortest way', $reach['depths'] === array(2 => 1, 3 => 1, 4 => 2, 5 => 3), json_encode($reach));
    $check('generations stop at the limit and say so', lineageReach($down, 1, 2, 100) === array('depths' => array(2 => 1, 3 => 1, 4 => 2), 'truncated' => true));
    $check('the number of entries is capped', lineageReach($down, 1, 10, 2)['truncated'] === true && count(lineageReach($down, 1, 10, 2)['depths']) === 2);
    $check('an entry with no daughter has an empty list', lineageReach($down, 9, 10, 100) === array('depths' => array(), 'truncated' => false));

    $check('an entry cannot be its own parent', lineageWouldCycle($down, 1, 1));
    $check('an entry cannot come from its daughter', lineageWouldCycle($down, 1, 2));
    $check('an entry cannot come from its grand-daughter', lineageWouldCycle($down, 1, 5));
    $check('an ancestor is fine as a second parent', !lineageWouldCycle($down, 4, 1));
    $check('an unrelated entry is fine', !lineageWouldCycle($down, 1, 9));
    $check('a sibling is fine', !lineageWouldCycle($down, 2, 3));

    // data that already has a loop (1 -> 2 -> 1) does not hang the search
    $loop = array(1 => array(2), 2 => array(1));
    $check('a loop already in the data ends', lineageReach(fn(int $id): array => $loop[$id] ?? array(), 1, 10, 100)['depths'] === array(2 => 1));

    // the kinds of entries (experiments and resources have a lineage too, in lineage_entity_links)
    $check('no kind, or an empty one, is the Database', lineageKind(null) === 'inventory' && lineageKind('') === 'inventory');
    $check('experiments and items are kinds', lineageKind('experiments') === 'experiments' && lineageKind(' items ') === 'items');
    $check('an unknown kind or a non-string is refused (no other table is ever read)', lineageKind('users') === null && lineageKind('experiments_templates') === null && lineageKind(7) === 'inventory');
    $check('every kind names its tables and its page', array_keys(\Elabftw\Elabftw\LINEAGE_KINDS) === array('inventory', 'experiments', 'items') && \Elabftw\Elabftw\LINEAGE_KINDS['items']['page'] === 'database.php');
    $check('the kind of the request starts as the Database and is set once', lineageKindNow() === 'inventory' && lineageKindNow('items') === 'items' && lineageKindNow() === 'items');

    echo $fail === 0 ? "ALL PASS\n" : "$fail FAILED\n";
    exit($fail === 0 ? 0 : 1);
}
