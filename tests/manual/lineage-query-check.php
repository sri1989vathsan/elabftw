<?php
/**
 * Lineage query, database branch: LineageQuery (web/lineage-query.inc.php) on stub data, no stack: ancestors and descendants, the depth limit,
 * cycles, the cap and 'truncated', every filter, the role of the last link, leaves only, and that unreadable or removed entries are counted, never named.
 *
 *   docker run --rm -v "$PWD":/w -w /w php:8.4-cli php tests/manual/lineage-query-check.php
 */
declare(strict_types=1);

namespace {
    require __DIR__ . '/../../web/lineage-graph.inc.php';
    require __DIR__ . '/../../web/lineage-query.inc.php';

    use Elabftw\Elabftw\LineageQuery;

    $fail = 0;
    $check = function (string $name, bool $ok, string $detail = '') use (&$fail): void {
        echo ($ok ? 'PASS ' : 'FAIL ') . $name . ($ok || $detail === '' ? '' : " -- $detail") . "\n";
        $fail += $ok ? 0 : 1;
    };

    // parent => [daughter => role the parent plays]
    //  1 -backbone-> 2, 1 -insert-> 3, 2 -> 4 (derived), 3 -primers-> 4, 4 -> 5, 4 -> 6 (hidden), 4 -> 7 (removed), 5 -> 8
    $down = array(1 => array(2 => 'backbone', 3 => 'insert'), 2 => array(4 => null), 3 => array(4 => 'primers'), 4 => array(5 => null, 6 => null, 7 => null), 5 => array(8 => 'insert'));
    $stub = function (array $down, array $nodes): array {
        $up = array();
        foreach ($down as $parent => $list) {
            foreach ($list as $daughter => $role) {
                $up[$daughter][$parent] = $role;
            }
        }
        $links = function (int $id, bool $isUp) use ($down, $up): array {
            $out = array();
            foreach (($isUp ? $up : $down)[$id] ?? array() as $other => $role) {
                $out[] = array('id' => $other, 'role' => $role);
            }
            return $out;
        };
        $describe = fn(int $id): array => $nodes[$id] ?? array('state' => 'removed', 'title' => 'Removed item', 'category' => 0, 'module' => '', 'created' => '');
        return array($links, $describe);
    };
    $nodes = array(
        1 => array('state' => 'ok', 'title' => 'pBase', 'category' => 1, 'module' => 'Plasmids', 'created' => '2026-01-05 10:00:00'),
        2 => array('state' => 'ok', 'title' => 'pBase-A', 'category' => 1, 'module' => 'Plasmids', 'created' => '2026-02-01 10:00:00'),
        3 => array('state' => 'ok', 'title' => 'gene X', 'category' => 2, 'module' => 'Inserts', 'created' => '2026-03-01 10:00:00'),
        4 => array('state' => 'ok', 'title' => 'pFinal', 'category' => 1, 'module' => 'Plasmids', 'created' => '2026-04-01 10:00:00'),
        5 => array('state' => 'ok', 'title' => 'HEK pFinal line', 'category' => 3, 'module' => 'Cell lines', 'created' => '2026-05-01 10:00:00'),
        6 => array('state' => 'hidden', 'title' => 'Item you cannot read', 'category' => 0, 'module' => '', 'created' => ''),
        7 => array('state' => 'removed', 'title' => 'Removed item', 'category' => 0, 'module' => '', 'created' => ''),
        8 => array('state' => 'ok', 'title' => 'HEK clone 3', 'category' => 3, 'module' => 'Cell lines', 'created' => '2026-06-01 10:00:00'),
    );
    [$links, $describe] = $stub($down, $nodes);
    $q = new LineageQuery($links, $describe);
    $ids = fn(array $r): array => array_column($r['rows'], 'id');

    $r = $q->run(1, 'descendants');
    $check('descendants with their generation', array_column($r['rows'], 'depth', 'id') === array(2 => 1, 3 => 1, 4 => 2, 5 => 3, 8 => 4), json_encode($r['rows']));
    $check('an unreadable and a removed entry are counted, not named, nothing behind them', $r['hidden'] === 1 && $r['removed'] === 1 && !str_contains(json_encode($r), 'cannot read'), json_encode($r));
    $check('the path from the start, with titles', $r['rows'][3]['path'] === array(array('id' => 1, 'title' => 'pBase'), array('id' => 2, 'title' => 'pBase-A'), array('id' => 4, 'title' => 'pFinal'), array('id' => 5, 'title' => 'HEK pFinal line')), json_encode($r['rows'][3]['path'] ?? null));
    $check('role of the last link: backbone, insert, derived', array_column($r['rows'], 'role', 'id')[2] === 'backbone' && array_column($r['rows'], 'role', 'id')[3] === 'insert' && array_column($r['rows'], 'role', 'id')[5] === 'derived');
    $check('depth limit', $ids($q->run(1, 'descendants', array('depth' => 2))) === array(2, 3, 4));
    $check('depth is capped at 25 and at least 1', $q->run(1, 'descendants', array('depth' => 999))['depth'] === 25 && $q->run(1, 'descendants', array('depth' => 0))['depth'] === 1);
    $check('default depth is 10', $q->run(1, 'descendants')['depth'] === 10);
    $check('module filter: the cell lines among the descendants', $ids($q->run(1, 'descendants', array('module' => 3))) === array(5, 8));
    $check('role filter on descendants: reached through an insert link', $ids($q->run(1, 'descendants', array('role' => 'insert'))) === array(3, 8));
    $check('text filter, any case', $ids($q->run(1, 'descendants', array('text' => 'hek'))) === array(5, 8));
    $check('created range', $ids($q->run(1, 'descendants', array('from' => '2026-03-01', 'to' => '2026-05-01'))) === array(3, 4, 5));
    $check('leaves only: what has nothing made from it', $ids($q->run(1, 'descendants', array('leaves' => true))) === array(8));
    $check('leaves only counts an unreadable daughter as a daughter', !in_array(4, $ids($q->run(1, 'descendants', array('leaves' => true))), true));
    $a = $q->run(8, 'ancestors');
    $check('ancestors', array_column($a['rows'], 'depth', 'id') === array(5 => 1, 4 => 2, 2 => 3, 3 => 3, 1 => 4), json_encode($a['rows']));
    $check('ancestors with role backbone: the backbone of its daughter (1 is the backbone of 2)', $ids($q->run(4, 'ancestors', array('role' => 'backbone'))) === array(1));
    $check('ancestors with role primers: the primer entry of its daughter', $ids($q->run(4, 'ancestors', array('role' => 'primers'))) === array(3));
    $check('ancestors of the first entry: none', $ids($q->run(1, 'ancestors')) === array());

    // a loop in bad data: 1 -> 2 -> 3 -> 1
    [$l2, $d2] = $stub(array(1 => array(2 => null), 2 => array(3 => null), 3 => array(1 => null)), array(1 => $nodes[1], 2 => $nodes[2], 3 => $nodes[4]));
    $check('a loop in the data ends and does not list the start', $ids((new LineageQuery($l2, $d2))->run(1, 'descendants')) === array(2, 3));

    // the cap
    $wide = array(1 => array());
    $all = array(1 => $nodes[1]);
    for ($i = 2; $i <= 30; $i++) {
        $wide[1][$i] = null;
        $all[$i] = array('state' => 'ok', 'title' => "c$i", 'category' => 1, 'module' => 'Plasmids', 'created' => '2026-01-01 00:00:00');
    }
    [$l3, $d3] = $stub($wide, $all);
    $capped = (new LineageQuery($l3, $d3, 10))->run(1, 'descendants');
    $check('the result is capped and flagged truncated', count($capped['rows']) === 10 && $capped['truncated'] === true);
    $check('not truncated when everything fits', (new LineageQuery($l3, $d3, 29))->run(1, 'descendants')['truncated'] === false);

    // an unreadable entry in the middle hides everything behind it
    $dn = array(1 => array(2 => null), 2 => array(3 => null));
    [$l4, $d4] = $stub($dn, array(1 => $nodes[1], 2 => $nodes[6], 3 => $nodes[4]));
    $m = (new LineageQuery($l4, $d4))->run(1, 'descendants');
    $check('nothing is shown behind an entry that cannot be read', $m['rows'] === array() && $m['hidden'] === 1);

    echo $fail === 0 ? "ALL PASS\n" : "$fail FAILED\n";
    exit($fail === 0 ? 0 : 1);
}
