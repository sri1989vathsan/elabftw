<?php

// Free placement of label texts (web/label-layout.php) without a printer: the ZPL and the preview of a few layouts are checked against the
// positions they were given (300 dpi, the lab's 31 x 15 mm label, read upright and turned by 180 degrees). Nothing is sent anywhere.
// Run: php tests/manual/label-layout-check.php   (in the web container: docker exec -i <web> php < ... needs the two web files next to it, see SOAK-TEST.md)
declare(strict_types=1);

require_once __DIR__ . '/../../web/label-markup.php';
require_once __DIR__ . '/../../web/label-layout.php';

use Elabftw\Elabftw\LabelFreeLayout;

$fail = 0;
$ok = static function (string $name, bool $pass, string $detail = '') use (&$fail): void {
    echo ($pass ? 'ok   ' : 'FAIL ') . $name . ($pass ? '' : ' ' . $detail) . "\n";
    $fail += $pass ? 0 : 1;
};
$fontDir = (getenv('LABEL_FONT_DIR') ?: __DIR__ . '/../../vendor/mpdf/mpdf/ttfonts') . '/';
$canDraw = function_exists('imagettftext') && is_file($fontDir . 'DejaVuSansCondensed.ttf');
$fontFile = static fn(array $s): string => $fontDir . 'DejaVuSansCondensed' . ($s['bold'] || $s['italic'] ? '-' : '') . ($s['bold'] ? 'Bold' : '') . ($s['italic'] ? 'Oblique' : '') . '.ttf';
$advance = static function (string $text, int $size, array $style) use ($fontFile): int {
    $with = imagettfbbox($size * 0.75, 0, $fontFile($style), 'x' . $text . 'x');
    $without = imagettfbbox($size * 0.75, 0, $fontFile($style), 'xx');
    return max(0, (int) (($with[2] - $with[0]) - ($without[2] - $without[0])));
};
$draw = array('can' => $canDraw, 'font' => $fontFile, 'advance' => $advance);
$dots = static fn(float $mm): int => (int) round($mm * 300 / 25.4);
// 31 x 15 mm at 300 dpi = 366 x 177 dots
$label = array('width' => 366, 'height' => 177, 'dpi' => 300, 'off_x' => 0, 'off_y' => 0, 'rotated' => false, 'font_mm' => 2.9);
$values = array('id_line' => '1374', 'title' => 'pUC19 *mini*', 'id' => '1374', 'my_id' => '', 'module' => '', 'date' => '');
$fields = array('Lot' => 'L-22', 'Empty' => '');

// clean: clamps, drops what is not a box, keeps at most 12
$c = LabelFreeLayout::clean(array(array('text' => "a\nb", 'x_mm' => -3, 'y_mm' => 500, 'size_mm' => 99), 'junk', array('text' => 'c', 'x_mm' => 'x')));
$ok('clean: newline becomes a space, x/y/size clamped', $c[0] === array('text' => 'a b', 'x_mm' => 0.0, 'y_mm' => 200.0, 'size_mm' => 20.0, 'w_mm' => 0.0), json_encode($c));
$ok('clean: a non-box is dropped, a bad number is 0', count($c) === 2 && $c[1]['x_mm'] === 0.0, json_encode($c));
$ok('clean: at most 12 boxes', count(LabelFreeLayout::clean(array_fill(0, 20, array('text' => 'x')))) === 12);
$ok('clean: a JSON string (the saved column) is read', LabelFreeLayout::clean('[{"text":"t","x_mm":1,"y_mm":2}]')[0]['y_mm'] === 2.0);
$ok('clean: null / not a list = no layout', LabelFreeLayout::clean(null) === null && LabelFreeLayout::clean(false) === null);

// chosen: the request wins (false = stacked lines), else the format's saved layout, never for a sample
$format = array('label_free_layout' => '[{"text":"{title}","x_mm":3,"y_mm":4}]');
$ok('chosen: no key in the request = the format layout', LabelFreeLayout::chosen(array(), $format, false)[0]['text'] === '{title}');
$ok('chosen: boxes false = the stacked lines (today)', LabelFreeLayout::chosen(array('boxes' => false), $format, false) === null);
$ok('chosen: a sample never takes the format layout', LabelFreeLayout::chosen(array(), $format, true) === null);
$ok('chosen: a format without a layout = the stacked lines', LabelFreeLayout::chosen(array(), array('label_free_layout' => null), false) === null);

// fill: fields replaced and escaped (a * in a value is text), a box with an empty field is left out
$ok('fill: values and fields', LabelFreeLayout::fill('{id_line} Lot {field:Lot}', $values, $fields) === '1374 Lot L-22');
$ok('fill: a * in a value is escaped', LabelFreeLayout::fill('{title}', $values, $fields) === 'pUC19 \\*mini\\*');
$ok('fill: an empty field leaves the box out', LabelFreeLayout::fill('x {field:Empty}', $values, $fields) === '');

// two texts on the same line and one alone in the bottom right corner, read upright
$boxes = LabelFreeLayout::clean(array(
    array('text' => '{id_line}', 'x_mm' => 1, 'y_mm' => 2, 'size_mm' => 0),
    array('text' => 'Lot {field:Lot}', 'x_mm' => 15, 'y_mm' => 2, 'size_mm' => 2),
    array('text' => 'BR', 'x_mm' => 25, 'y_mm' => 11, 'size_mm' => 3),
    array('text' => 'gone {field:Empty}', 'x_mm' => 5, 'y_mm' => 5),
));
$r = LabelFreeLayout::render($boxes, $label, $values, $fields, $draw);
$size0 = $dots(2.9);
$expect0 = sprintf('^FT%d,%d^A0N,%d,%d^FH\^FD1374^FS', $dots(1), $dots(2) + (int) round($size0 * 0.8), $size0, $size0);
$ok('upright: box 1 at its x and baseline, format text size', $r['zpl'][0] === $expect0, $r['zpl'][0] . ' vs ' . $expect0);
$expect1 = sprintf('^FT%d,%d^A0N,%d,%d^FH\^FDLot L-22^FS', $dots(15), $dots(2) + (int) round($dots(2) * 0.8), $dots(2), $dots(2));
$ok('upright: box 2 on the same line, its own size', $r['zpl'][1] === $expect1, $r['zpl'][1] . ' vs ' . $expect1);
$ok('upright: the box with an empty field is left out', count($r['zpl']) === 3 && $r['lines'] === array('1374', 'Lot L-22', 'BR'), json_encode($r['lines']));
$ok('upright: preview text at the same place as the ZPL', $r['elements'][2]['x'] === $dots(25) && $r['elements'][2]['y'] === $dots(11) + (int) round($dots(3) * 0.8) && $r['elements'][2]['box'] === 2, json_encode($r['elements'][2]));
$ok('upright: the drag rectangle is the top-left corner as read', $r['rects'][1]['x'] === $dots(15) && $r['rects'][1]['y'] === $dots(2) && $r['rects'][1]['box'] === 1, json_encode($r['rects'][1]));

// the same layout on a label printed turned by 180 degrees: ^A0I from the opposite corner, the preview inverted
$turned = LabelFreeLayout::render($boxes, array('rotated' => true) + $label, $values, $fields, $draw);
$base = $dots(2) + (int) round($size0 * 0.8);
$expectT = sprintf('^FT%d,%d^A0I,%d,%d^FH\^FD1374^FS', 366 - $dots(1), 177 - $base, $size0, $size0);
$ok('turned: box 1 from the opposite corner with ^A0I', $turned['zpl'][0] === $expectT, $turned['zpl'][0] . ' vs ' . $expectT);
$ok('turned: preview inverted at the mirrored point', $turned['elements'][0]['inverted'] === true && $turned['elements'][0]['x'] === 366 - $dots(1) && $turned['elements'][0]['y'] === 177 - $base);
$ok('turned: drag rectangle stays as read', $turned['rects'][0] === $r['rects'][0], json_encode($turned['rects'][0]));

// the offsets move the print, not the preview
$moved = LabelFreeLayout::render($boxes, array('off_x' => 10, 'off_y' => -5) + $label, $values, $fields, $draw);
$ok('offsets: the ZPL moves, the preview does not', str_starts_with($moved['zpl'][0], sprintf('^FT%d,%d', $dots(1) + 10, $base - 5)) && $moved['elements'][0]['x'] === $r['elements'][0]['x'], $moved['zpl'][0]);

// mixed styles: a picture (^GFA) at ^FO of the box corner, upright and turned
if ($canDraw) {
    $styled = LabelFreeLayout::clean(array(array('text' => '**Bold** and [big]big[/big]', 'x_mm' => 4, 'y_mm' => 6, 'size_mm' => 2.5)));
    $s = LabelFreeLayout::render($styled, $label, $values, $fields, $draw);
    $ok('styled: a picture at the box corner', preg_match('/^\^FO(\d+),(\d+)\^GFA,/', $s['zpl'][0], $m) === 1 && (int) $m[1] === $dots(4) && (int) $m[2] === $dots(6), $s['zpl'][0] ?? '');
    $ok('styled: the preview picture has the same corner and the pieces', $s['elements'][0]['type'] === 'image' && $s['elements'][0]['x'] === $dots(4) && $s['elements'][0]['y'] === $dots(6) && count($s['elements'][0]['pieces']) === 3, json_encode(array_diff_key($s['elements'][0], array('src' => 1))));
    $ok('styled: the big piece is 1.4 times the bold one', abs($s['elements'][0]['pieces'][2]['size'] / $s['elements'][0]['pieces'][0]['size'] - 1.4) < 0.05, json_encode($s['elements'][0]['pieces']));
    $w = $s['rects'][0]['w'];
    $h = $s['rects'][0]['h'];
    $st = LabelFreeLayout::render($styled, array('rotated' => true) + $label, $values, $fields, $draw);
    $ok('styled turned: the picture from the opposite corner', preg_match('/^\^FO(\d+),(\d+)\^GFA,/', $st['zpl'][0], $m) === 1 && (int) $m[1] === 366 - $dots(4) - $w && (int) $m[2] === 177 - $dots(6) - $h, ($st['zpl'][0] ?? '') . " w=$w h=$h");
    $ok('styled turned: the bitmap is not the upright one (it is turned)', $st['zpl'][0] !== $s['zpl'][0]);
} else {
    echo "skip styled checks: GD or the DejaVu font is missing (set LABEL_FONT_DIR)\n";
}
// wrap: a width (w_mm) puts the words on several lines, each at the next line height; no width = one line as before
$wrapBoxes = LabelFreeLayout::clean(array(array('text' => 'alpha beta gamma delta', 'x_mm' => 2, 'y_mm' => 1, 'size_mm' => 2.5, 'w_mm' => 14)));
$ok('clean: w_mm is kept and clamped', $wrapBoxes[0]['w_mm'] === 14.0 && LabelFreeLayout::clean(array(array('text' => 'a', 'w_mm' => 999)))[0]['w_mm'] === 120.0);
$one = LabelFreeLayout::render(LabelFreeLayout::clean(array(array('text' => 'alpha beta', 'x_mm' => 2, 'y_mm' => 1, 'size_mm' => 2.5))), $label, $values, $fields, $draw);
$w = LabelFreeLayout::render($wrapBoxes, $label, $values, $fields, $draw);
$ok('wrap: no width and it fits = one line', count($one['zpl']) === 1, json_encode($one['zpl']));
$edge = LabelFreeLayout::render(LabelFreeLayout::clean(array(array('text' => 'one two three four five six seven eight nine ten', 'x_mm' => 20, 'y_mm' => 1, 'size_mm' => 2.5))), $label, $values, $fields, $draw);
$ok('wrap at the edge: a long text with no width goes onto several lines', count($edge['zpl']) >= 2, json_encode($edge['zpl']));
$ok('wrap at the edge: no line passes the right edge of the label', max(array_map(static fn(array $e): int => $e['x'] + (int) ceil(mb_strlen($e['text']) * $dots(2.5) * 0.56), $edge['elements'])) <= 366 + 1 || count(explode(' ', $edge['elements'][0]['text'])) === 1, json_encode($edge['elements']));
$ok('wrap: a width makes several lines', count($w['zpl']) >= 2, json_encode($w['zpl']));
$wsz = $dots(2.5);
$ok('wrap: the lines are at the same x, one line height apart', preg_match_all('/\^FT(\d+),(\d+)/', implode('', $w['zpl']), $mm) >= 2 && $mm[1][0] === $mm[1][1] && (int) $mm[2][1] - (int) $mm[2][0] === (int) ceil($wsz * 1.15), json_encode($mm));
$ok('wrap: all the words are printed, in order', implode(' ', array_map(static fn(string $z): string => preg_match('/\^FD(.*)\^FS/', $z, $m2) ? $m2[1] : '', $w['zpl'])) === 'alpha beta gamma delta', json_encode($w['zpl']));
$ok('wrap: the outline is the width wide and covers all lines', $w['rects'][0]['w'] === $dots(14) && $w['rects'][0]['h'] === count($w['zpl']) * (int) ceil($wsz * 1.15) && $w['rects'][0]['wrap'] === true, json_encode($w['rects'][0]));
$ok('wrap: every preview line belongs to the box', count($w['elements']) === count($w['zpl']) && $w['elements'][1]['box'] === 0);
$ok('wrap: no line is wider than the width (printer font estimate)', max(array_map(static fn(array $e): int => (int) ceil(mb_strlen($e['text']) * $wsz * 0.56), $w['elements'])) <= $dots(14) || count(explode(' ', $w['elements'][0]['text'])) === 1);
$wt = LabelFreeLayout::render($wrapBoxes, array('rotated' => true) + $label, $values, $fields, $draw);
$ok('wrap turned: the first line is the lowest one when read (^A0I)', count($wt['zpl']) === count($w['zpl']) && preg_match('/\^FT(\d+),(\d+)\^A0I/', $wt['zpl'][0], $m3) === 1 && preg_match('/\^FT(\d+),(\d+)\^A0I/', $wt['zpl'][1], $m4) === 1 && (int) $m4[2] < (int) $m3[2]);
if ($canDraw) {
    $sw = LabelFreeLayout::render(LabelFreeLayout::clean(array(array('text' => '**Bold words here** and *italic* words', 'x_mm' => 2, 'y_mm' => 1, 'size_mm' => 2.5, 'w_mm' => 16))), $label, $values, $fields, $draw);
    $ok('wrap styled: several pictures, a bold span keeps its style on the next line', count($sw['elements']) >= 2 && $sw['elements'][1]['pieces'][0]['bold'] === true, json_encode(array_map(static fn(array $e): array => array_diff_key($e, array('src' => 1)), $sw['elements'])));
    $ok('wrap styled: no picture is wider than the width', max(array_map(static fn(array $e): int => $e['w'], $sw['elements'])) <= $dots(16) + 2 || count($sw['elements'][0]['pieces']) === 1, json_encode(array_map(static fn(array $e): int => $e['w'], $sw['elements'])));
}
exit($fail === 0 ? 0 : 1);
