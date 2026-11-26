<?php

/**
 * @copyright 2026 eLabFTW contributors
 * @license AGPL-3.0
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use function count;
use function in_array;
use function is_string;
use function strtolower;
use function trim;

/**
 * Fork-only, no database and no session: the plain logic of the lineage (lineage.php), so that it can be checked without a stack
 * (tests/manual/lineage-logic-check.php). A link goes from the entry (the daughter) to the parent it was made from.
 */
const LINEAGE_ROLES = array('backbone', 'insert', 'primers', 'template', 'derived', 'other');

/** The role a link has when nothing was written for it: every link that existed before the roles was "derived from" */
const LINEAGE_DEFAULT_ROLE = 'derived';

/**
 * The role as written in a request, null when it is not one of the roles
 */
function lineageRole(mixed $role): ?string
{
    $role = is_string($role) ? strtolower(trim($role)) : '';
    return in_array($role, LINEAGE_ROLES, true) ? $role : null;
}

/**
 * Everything reachable from $start with $next (id => list of neighbours), the generation of each (1 = a direct neighbour), the start itself
 * excluded even when there is a loop in the data. Stops at $maxDepth generations or $maxNodes entries ('truncated' says it did).
 *
 * @param callable(int): array<int, int> $next
 * @return array{depths: array<int, int>, truncated: bool}
 */
function lineageReach(callable $next, int $start, int $maxDepth, int $maxNodes): array
{
    $depths = array();
    $seen = array($start => true);
    $level = array($start);
    $truncated = false;
    for ($depth = 1; $level !== array(); $depth++) {
        $following = array();
        foreach ($level as $id) {
            foreach ($next($id) as $other) {
                $other = (int) $other;
                if (isset($seen[$other])) {
                    continue;
                }
                if ($depth > $maxDepth || count($depths) >= $maxNodes) {
                    $truncated = true;
                    continue;
                }
                $seen[$other] = true;
                $depths[$other] = $depth;
                $following[] = $other;
            }
        }
        $level = $following;
    }
    return array('depths' => $depths, 'truncated' => $truncated);
}

/**
 * Would "$child comes from $parent" make an entry its own ancestor? True when $parent is $child or one of its descendants.
 * When the search is cut short the answer is yes (a link is refused rather than risking a loop).
 *
 * @param callable(int): array<int, int> $daughtersOf
 */
function lineageWouldCycle(callable $daughtersOf, int $child, int $parent): bool
{
    if ($child === $parent) {
        return true;
    }
    $reach = lineageReach($daughtersOf, $child, 1000, 5000);
    return isset($reach['depths'][$parent]) || $reach['truncated'];
}
