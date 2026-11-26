<?php

/**
 * @copyright 2026 eLabFTW contributors
 * @license AGPL-3.0
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use Closure;

use function array_map;
use function count;
use function max;
use function min;
use function mb_stripos;
use function substr;
use function trim;

/**
 * Fork-only, no database: the deterministic lineage query (all ancestors or all descendants of an entry, filtered), a plain breadth-first walk with a
 * visited set (a loop in bad data cannot make it run for ever). The data comes from two functions so that a check can run it on stub data
 * (tests/manual/lineage-query-check.php); lineage-query.php gives it the database and the read permissions.
 *
 *  - $links(int $id, bool $up): list<array{id: int, role: ?string}>  the parents (up) or the daughters (down) of an entry, with the role the
 *    parent plays in the link (null = derived)
 *  - $describe(int $id): array{state: string, title: string, category: int, module: string, created: string}  state is ok, removed or hidden
 *
 * The walk goes only through readable entries. An entry that is removed or that the requester cannot read is counted ('removed', 'hidden') but never
 * named, and nothing behind it is followed (what is behind it could leak what it is). The filters apply to the entries of the result only.
 */
final class LineageQuery
{
    public const int DEFAULT_DEPTH = 10;
    public const int MAX_DEPTH = 25;
    public const int MAX_RESULTS = 2000;
    private const int MAX_VISITED = 20000;

    /**
     * @param Closure(int, bool): array<int, array{id: int, role: ?string}> $links
     * @param Closure(int): array{state: string, title: string, category: int, module: string, created: string} $describe
     */
    public function __construct(private Closure $links, private Closure $describe, private int $maxResults = self::MAX_RESULTS) {}

    /**
     * @param array{depth?: int, module?: int, role?: string, text?: string, from?: string, to?: string, leaves?: bool} $filters from and to are
     *        dates (YYYY-MM-DD) of the creation of an entry of the result
     * @return array{rows: list<array<string, mixed>>, hidden: int, removed: int, truncated: bool, depth: int}
     */
    public function run(int $start, string $direction, array $filters = array()): array
    {
        $up = $direction === 'ancestors';
        $maxDepth = max(1, min(self::MAX_DEPTH, (int) ($filters['depth'] ?? self::DEFAULT_DEPTH)));
        $text = trim((string) ($filters['text'] ?? ''));
        $rows = array();
        $hidden = 0;
        $removed = 0;
        $truncated = false;
        $seen = array($start => true);
        // what the walk keeps of an entry: its generation, the way from the start (ids) and the role of the last link
        $level = array(array('id' => $start, 'path' => array($start), 'role' => null));
        for ($depth = 1; $level !== array() && !$truncated; $depth++) {
            $following = array();
            foreach ($level as $from) {
                foreach (($this->links)($from['id'], $up) as $link) {
                    $id = (int) $link['id'];
                    if (isset($seen[$id])) {
                        continue;
                    }
                    if (count($seen) >= self::MAX_VISITED) {
                        $truncated = true;
                        break 3;
                    }
                    $seen[$id] = true;
                    $info = ($this->describe)($id);
                    if ($info['state'] === 'hidden') {
                        $hidden++;
                        continue;
                    }
                    if ($info['state'] !== 'ok') {
                        $removed++;
                        continue;
                    }
                    $role = $link['role'] ?? null;
                    $role = $role === null || $role === '' ? LINEAGE_DEFAULT_ROLE : (string) $role;
                    $step = array('id' => $id, 'path' => array(...$from['path'], $id), 'role' => $role);
                    // an entry deeper than the limit is not followed (it is not in the result either)
                    if ($depth < $maxDepth) {
                        $following[] = $step;
                    }
                    if (!$this->matches($info, $role, $text, $filters)) {
                        continue;
                    }
                    if ($filters['leaves'] ?? false) {
                        // a leaf: nothing was made from it (whatever it is, a daughter that cannot be read counts)
                        if (($this->links)($id, false) !== array()) {
                            continue;
                        }
                    }
                    if (count($rows) >= $this->maxResults) {
                        $truncated = true;
                        break 3;
                    }
                    $rows[] = array(
                        'id' => $id,
                        'title' => $info['title'],
                        'module' => $info['module'],
                        'depth' => $depth,
                        'role' => $role,
                        'path' => array_map(fn(int $node): array => array('id' => $node, 'title' => ($this->describe)($node)['title']), $step['path']),
                    );
                }
            }
            $level = $following;
        }
        return array('rows' => $rows, 'hidden' => $hidden, 'removed' => $removed, 'truncated' => $truncated, 'depth' => $maxDepth);
    }

    /**
     * @param array{state: string, title: string, category: int, module: string, created: string} $info
     * @param array<string, mixed> $filters
     */
    private function matches(array $info, string $role, string $text, array $filters): bool
    {
        if (($filters['module'] ?? 0) > 0 && $info['category'] !== (int) $filters['module']) {
            return false;
        }
        if (($filters['role'] ?? '') !== '' && $role !== $filters['role']) {
            return false;
        }
        if ($text !== '' && mb_stripos($info['title'], $text) === false) {
            return false;
        }
        $day = substr($info['created'], 0, 10);
        if (($filters['from'] ?? '') !== '' && ($day === '' || $day < $filters['from'])) {
            return false;
        }
        return !(($filters['to'] ?? '') !== '' && ($day === '' || $day > $filters['to']));
    }
}
