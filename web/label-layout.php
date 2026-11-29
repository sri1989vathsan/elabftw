<?php

/**
 * @package elabftw
 */

declare(strict_types=1);

namespace Elabftw\Elabftw;

use function array_key_exists;
use function array_map;
use function array_slice;
use function array_values;
use function base64_encode;
use function ceil;
use function imagecolorallocate;
use function imagecolorat;
use function imagecreatetruecolor;
use function imagefilledrectangle;
use function imagepng;
use function imagerotate;
use function imagesetpixel;
use function imagettftext;
use function is_array;
use function is_numeric;
use function is_string;
use function json_decode;
use function max;
use function mb_strlen;
use function mb_substr;
use function min;
use function ob_get_clean;
use function ob_start;
use function preg_replace_callback;
use function round;
use function sprintf;
use function str_replace;
use function trim;

/**
 * Free placement of the texts of a label (fork-only; used by label-print.php). Each text is a box the user drags anywhere in the preview of the
 * print dialog (label-dialog.js): {text, x_mm, y_mm, size_mm, w_mm}, x/y the top-left corner of the text as the label is read, size_mm the text height
 * (0 = that of the format), w_mm the width the text wraps at (0 = no width of its own: it wraps at the right edge of the label when it is too long). A format can keep a layout (registry_label_formats.label_free_layout, migration 162). Without a layout the label is
 * the stacked lines of label-print.php, as before.
 *
 * A text keeps the mixed styles of label-markup.php (** bold, * italic, [big], [small]) and the {fields} of the entry; a text whose field is
 * empty is left out, like a line. A plain text is the printer's font (^FT at its baseline, ^A0N, or ^A0I from the opposite corner when the label
 * is printed turned by 180 degrees); a styled text is a picture (^GFA), the same picture the preview shows.
 */
final class LabelFreeLayout
{
    public const MAX_BOXES = 12;

    /**
     * The boxes of a request or of a saved layout, cleaned; null when there are none to use
     *
     * @return list<array{text: string, x_mm: float, y_mm: float, size_mm: float, w_mm: float}>|null
     */
    public static function clean(mixed $given): ?array
    {
        if (is_string($given)) {
            $given = json_decode($given, true);
        }
        if (!is_array($given)) {
            return null;
        }
        $out = array();
        foreach (array_slice(array_values($given), 0, self::MAX_BOXES) as $box) {
            if (!is_array($box)) {
                continue;
            }
            $num = static fn(string $key, float $min, float $max): float => isset($box[$key]) && is_numeric($box[$key]) ? round(max($min, min($max, (float) $box[$key])), 2) : 0.0;
            $out[] = array(
                'text' => trim(mb_substr(str_replace(array("\r", "\n", "\t"), ' ', (string) ($box['text'] ?? '')), 0, 240)),
                'x_mm' => $num('x_mm', 0, 120),
                'y_mm' => $num('y_mm', 0, 200),
                'size_mm' => $num('size_mm', 0, 20),
                'w_mm' => $num('w_mm', 0, 120),
            );
        }
        return $out;
    }

    /**
     * Which boxes a label uses: those of the request when it has the key 'boxes' (false or null there = the stacked lines), else the layout saved
     * in the format. A sample of the Labels tab is drawn from the form being edited, so it never takes the layout of another format.
     *
     * @return list<array{text: string, x_mm: float, y_mm: float, size_mm: float, w_mm: float}>|null
     */
    public static function chosen(array $payload, array $format, bool $sample): ?array
    {
        if (array_key_exists('boxes', $payload)) {
            return self::clean($payload['boxes']);
        }
        if ($sample) {
            return null;
        }
        $saved = self::clean($format['label_free_layout'] ?? null);
        return $saved === array() ? null : $saved;
    }

    /** The text of a box with the values of the entry; '' when one of its fields is empty (the box is then left out) */
    public static function fill(string $template, array $values, array $fields): string
    {
        $empty = false;
        $text = trim((string) preg_replace_callback('/\{(field:)?([^}]+)\}/', static function (array $m) use ($values, $fields, &$empty): string {
            $value = $m[1] === 'field:' ? ($fields[$m[2]] ?? '') : ($values[$m[2]] ?? '');
            $empty = $empty || $value === '';
            return LabelMarkup::escape((string) $value);
        }, $template));
        return $empty ? '' : $text;
    }

    /**
     * The ZPL and the preview of the boxes.
     *
     * $label: width, height (dots), dpi, off_x, off_y (dots), rotated, font_mm (the text height of the format).
     * $draw: can (GD and the font are there), font (fn(array style): string, the font file), advance (fn(string, int, array style): int).
     *
     * @return array{zpl: list<string>, elements: list<array<string, mixed>>, rects: list<array<string, mixed>>, lines: list<string>}
     */
    public static function render(array $boxes, array $label, array $values, array $fields, array $draw): array
    {
        $dots = static fn(float $mm): int => (int) round($mm * $label['dpi'] / 25.4);
        $width = (int) $label['width'];
        $height = (int) $label['height'];
        $rotated = (bool) $label['rotated'];
        $clean = static fn(string $text): string => str_replace(array('^', '~', '\\'), ' ', $text);
        $out = array('zpl' => array(), 'elements' => array(), 'rects' => array(), 'lines' => array());
        foreach ($boxes as $index => $box) {
            $text = self::fill($box['text'], $values, $fields);
            if ($text === '') {
                continue;
            }
            $size = max(8, $dots($box['size_mm'] > 0 ? $box['size_mm'] : (float) $label['font_mm']));
            $x = $dots($box['x_mm']);
            $y = $dots($box['y_mm']);
            $parsed = LabelMarkup::parse($text);
            // the text as label-print.php keeps its lines (with the markers; it reads them once more for the answer)
            $out['lines'][] = $text;
            $styled = $parsed['marked'] && $draw['can'];
            $pieces = $styled ? $parsed['pieces'] : array(array('text' => $parsed['plain'], 'bold' => false, 'italic' => false, 'scale' => 1.0));
            $biggest = max(array_map(static fn(array $p): float => $p['scale'], $pieces));
            $rowSize = max(8, (int) round($size * $biggest));
            $lineH = (int) ceil($rowSize * 1.15);
            $pieceSize = static fn(array $p): int => max(1, (int) round($rowSize * $p['scale'] / $biggest));
            // the room a piece of text takes: the picture's own advance, or as label-print.php reckons it for the printer's font (0.56 of the height a letter)
            $measure = static fn(string $t, array $p): int => $styled
                ? (int) $draw['advance']($t, $pieceSize($p), array('bold' => $p['bold'], 'italic' => $p['italic']))
                : (int) ceil(mb_strlen($t) * $size * 0.56);
            // a width (w_mm) wraps the text onto several lines at the spaces; 0 = one line. A word longer than the width keeps its own line.
            // with no width of its own a text wraps at the right edge of the label, so a long text never runs off it
            $explicit = $box['w_mm'] > 0;
            $maxW = $explicit ? max(8, $dots($box['w_mm'])) : max(8, $width - $x - max(0, (int) $label['off_x']));
            $total = 0;
            foreach ($pieces as $piece) {
                $total += $measure($piece['text'], $piece);
            }
            $split = $total > $maxW;
            $lines = array(array());
            $widths = array(0);
            foreach ($pieces as $piece) {
                foreach ($split ? (preg_split('/(?<= )/u', $piece['text'], -1, PREG_SPLIT_NO_EMPTY) ?: array()) : array($piece['text']) as $word) {
                    $last = count($lines) - 1;
                    if ($split && $widths[$last] > 0 && $widths[$last] + $measure(rtrim($word), $piece) > $maxW) {
                        $lines[] = array();
                        $widths[] = 0;
                        ++$last;
                    }
                    $lines[$last][] = array('text' => $word) + $piece;
                    $widths[$last] += $measure($word, $piece);
                }
            }
            $lines = array_values(array_filter(array_map(static function (array $line) use ($split): array {
                if ($split && $line !== array()) {
                    $line[count($line) - 1]['text'] = rtrim($line[count($line) - 1]['text']);
                }
                return array_values(array_filter($line, static fn(array $p): bool => $p['text'] !== ''));
            }, $lines), static fn(array $line): bool => $line !== array()));
            $widest = 0;
            foreach ($lines as $row => $line) {
                $lineY = $y + $row * $lineH;
                if ($styled) {
                    $ops = array();
                    $pieceInfo = array();
                    $total = 0;
                    foreach ($line as $piece) {
                        $ps = $pieceSize($piece);
                        $style = array('bold' => $piece['bold'], 'italic' => $piece['italic']);
                        $w = $draw['advance']($piece['text'], $ps, $style);
                        $ops[] = array('text' => $piece['text'], 'size' => $ps, 'file' => $draw['font']($style), 'x' => $total);
                        $pieceInfo[] = array('text' => $piece['text'], 'bold' => $piece['bold'], 'italic' => $piece['italic'], 'size' => $ps, 'w' => $w);
                        $total += $w;
                    }
                    // the picture is as wide as the text (a little more for a slanted last letter), never past the edge of the label
                    $w = max(8, min($total + (int) ceil($rowSize * 0.15), $width - $x));
                    $widest = max($widest, $w);
                    $h = $lineH;
                    $image = imagecreatetruecolor($w, $h);
                    $white = (int) imagecolorallocate($image, 255, 255, 255);
                    $black = (int) imagecolorallocate($image, 0, 0, 0);
                    imagefilledrectangle($image, 0, 0, $w - 1, $h - 1, $white);
                    foreach ($ops as $op) {
                        imagettftext($image, $op['size'] * 0.75, 0, $op['x'], (int) round($rowSize * 0.8), $black, $op['file'], $op['text']);
                    }
                    if ($rotated) {
                        $image = imagerotate($image, 180, $white) ?: $image;
                    }
                    $bitmap = self::bitmap($image, $w, $h);
                    $readX = $x + (int) $label['off_x'];
                    $readY = $lineY + (int) $label['off_y'];
                    $px = max(0, $rotated ? $width - $readX - $w : $readX);
                    $py = max(0, $rotated ? $height - $readY - $h : $readY);
                    $out['zpl'][] = sprintf('^FO%d,%d^GFA,%d,%d,%d,%s^FS', $px, $py, $bitmap['total'], $bitmap['total'], $bitmap['row_bytes'], $bitmap['hex']);
                    // the preview is the label as it is on the stock, without the offsets (as for the stacked lines)
                    $out['elements'][] = array('type' => 'image', 'box' => $index, 'x' => $rotated ? $width - $x - $w : $x, 'y' => $rotated ? $height - $lineY - $h : $lineY, 'w' => $w, 'h' => $h, 'src' => 'data:image/png;base64,' . base64_encode($bitmap['png']), 'pieces' => $pieceInfo);
                    continue;
                }
                $plain = '';
                foreach ($line as $piece) {
                    $plain .= $piece['text'];
                }
                $baseline = $lineY + (int) round($size * 0.8);
                $readX = $x + (int) $label['off_x'];
                $readY = $baseline + (int) $label['off_y'];
                $px = max(0, $rotated ? $width - $readX : $readX);
                $py = max(0, $rotated ? $height - $readY : $readY);
                $out['zpl'][] = sprintf('^FT%d,%d^A0%s,%d,%d^FH\^FD%s^FS', $px, $py, $rotated ? 'I' : 'N', $size, $size, $clean($plain));
                $out['elements'][] = array('type' => 'text', 'box' => $index, 'x' => $rotated ? $width - $x : $x, 'y' => $rotated ? $height - $baseline : $baseline, 'h' => $size, 'text' => $plain, 'inverted' => $rotated);
                $widest = max($widest, max(8, (int) ceil(mb_strlen($plain) * $size * 0.56)));
            }
            // the outline in the preview: the wrap width when there is one, else the widest line
            $out['rects'][] = array('box' => $index, 'x' => $x, 'y' => $y, 'w' => $explicit ? $maxW : $widest, 'h' => max(1, count($lines)) * $lineH, 'wrap' => $explicit);
        }
        return $out;
    }

    /**
     * A picture as one bit per dot (^GFA hex, black where the ink is dark) and the same black and white picture as a PNG for the preview
     *
     * @return array{hex: string, png: string, total: int, row_bytes: int}
     */
    private static function bitmap(\GdImage $image, int $w, int $h): array
    {
        $rowBytes = (int) ceil($w / 8);
        $hex = '';
        $flat = imagecreatetruecolor($w, $h);
        $flatWhite = (int) imagecolorallocate($flat, 255, 255, 255);
        $flatBlack = (int) imagecolorallocate($flat, 0, 0, 0);
        imagefilledrectangle($flat, 0, 0, $w - 1, $h - 1, $flatWhite);
        for ($py = 0; $py < $h; ++$py) {
            for ($bx = 0; $bx < $rowBytes; ++$bx) {
                $byte = 0;
                for ($bit = 0; $bit < 8; ++$bit) {
                    $px = $bx * 8 + $bit;
                    if ($px < $w && ((imagecolorat($image, $px, $py) >> 8) & 0xFF) < 160) {
                        $byte |= 0x80 >> $bit;
                        imagesetpixel($flat, $px, $py, $flatBlack);
                    }
                }
                $hex .= sprintf('%02X', $byte);
            }
        }
        ob_start();
        imagepng($flat);
        $png = (string) ob_get_clean();
        return array('hex' => $hex, 'png' => $png, 'total' => $rowBytes * $h, 'row_bytes' => $rowBytes);
    }
}
