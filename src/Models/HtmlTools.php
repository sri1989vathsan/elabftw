<?php

/**
 * @author eLabFTW contributors
 * @license AGPL-3.0
 */

declare(strict_types=1);

namespace Elabftw\Models;

use Elabftw\Elabftw\FeatureFlags;
use Elabftw\Enums\Action;
use Elabftw\Enums\Storage;
use Elabftw\Exceptions\ImproperActionException;
use Elabftw\Exceptions\ResourceNotFoundException;
use Elabftw\Interfaces\QueryParamsInterface;
use Elabftw\Models\Users\Users;
use Elabftw\Traits\SetIdTrait;
use JsonException;
use League\Flysystem\Filesystem;
use Override;
use PDO;
use Symfony\Component\HttpFoundation\File\UploadedFile;
use Throwable;
use ZipArchive;

use function array_key_exists;
use function array_sum;
use function basename;
use function count;
use function dirname;
use function fclose;
use function fopen;
use function in_array;
use function is_array;
use function is_string;
use function json_decode;
use function ltrim;
use function mb_substr;
use function pathinfo;
use function preg_match;
use function sprintf;
use function str_ends_with;
use function str_replace;
use function strtolower;
use function trim;

/**
 * Instance-wide HTML tools installed by a sysadmin.
 *
 * Packages live below /elabftw/uploads/html-tools, which is part of the
 * normal persistent uploads mount. They are only ever served through the
 * sandboxed HTML tool controller, never as regular uploaded attachments.
 */
final class HtmlTools extends AbstractRest
{
    use SetIdTrait;

    public const string STORAGE_ROOT = 'html-tools';

    private const int MAX_ARCHIVE_BYTES = 25_000_000;

    private const int MAX_EXPANDED_BYTES = 75_000_000;

    private const int MAX_FILES = 500;

    private const int MAX_MANIFEST_BYTES = 65_536;

    /** Files with these extensions must never become part of an installed package. */
    private const array BLOCKED_EXTENSIONS = array(
        'cgi', 'htaccess', 'phar', 'php', 'php3', 'php4', 'php5', 'phtml', 'pl', 'py', 'sh',
    );

    private Filesystem $filesystem;

    /** The feature is on: built in (FeatureFlags::HTML_TOOLS) and switched on by a sysadmin (config custom_html_tools_enabled, off by default). */
    public static function isOn(): bool
    {
        return FeatureFlags::HTML_TOOLS && (string) (Config::getConfig()->configArr['custom_html_tools_enabled'] ?? '0') === '1';
    }

    public function __construct(private Users $requester, ?int $id = null)
    {
        // the code flag says the feature exists in this build; the sysadmin's switch (Administration, HTML tools) says it is on
        if (!self::isOn()) {
            throw new ResourceNotFoundException();
        }
        parent::__construct();
        $this->setId($id);
        $this->filesystem = Storage::LOCAL->getStorage()->getFs();
    }

    #[Override]
    public function getApiPath(): string
    {
        return 'api/v2/html_tools/';
    }

    /** Tools that ship with the fork (src/html-tools-bundled/): installed disabled, once, by seedBundled(). */
    private const array BUNDLED = array(
        'qpcr' => array(
            'file' => 'qpcr.html',
            'name' => 'qPCR Protocol Builder (bundled)',
            'description' => 'Assign samples and primer pairs to a 96-well plate, get master-mix volumes per gene, and send the plate, master mix or protocol to the main text.',
        ),
        'lentivirus' => array(
            'file' => 'lentivirus.html',
            'name' => 'Lentivirus Production & Transduction (bundled)',
            'description' => 'End-to-end lentiviral workflow: HEK293T production calculator, harvest and concentration steps, and a transduction planner with plate-map well assignment; sends plates, tables and the protocol to the main text.',
        ),
        'transfection' => array(
            'file' => 'transfection.html',
            'name' => 'Transfection Batch Calculator (bundled)',
            'description' => 'Plate-map or list-based batch calculator for jetOPTIMUS and Lipofectamine 3000 with any number of plasmids per condition; sends the plate and its plasmids to the main text.',
        ),
        'lab-calculator' => array(
            'file' => 'lab-calculator.html',
            'name' => 'Lab Calculator (bundled)',
            'description' => 'Unit conversion, dilutions (C1V1=C2V2), molarity, Beer-Lambert and cell passaging; pick a result or table to send it to the main text.',
        ),
    );

    #[Override]
    public function readAll(?QueryParamsInterface $queryParams = null): array
    {
        $this->seedBundled();
        $where = $this->requester->isSysadmin() ? '' : 'WHERE h.enabled = 1';
        $sql = sprintf(
            'SELECT h.id, h.name, h.description, h.version, h.entrypoint, h.enabled,
                h.uploaded_by, h.created_at, h.updated_at,
                TRIM(CONCAT(u.firstname, " ", u.lastname)) AS uploaded_by_name,
                COALESCE(p.bookmarked, 0) AS bookmarked, COALESCE(p.hidden, 0) AS hidden
            FROM html_tools AS h
            LEFT JOIN users AS u ON (u.userid = h.uploaded_by)
            LEFT JOIN custom_html_tool_user_prefs AS p ON (p.tool_id = h.id AND p.users_id = :userid)
            %s
            ORDER BY h.name ASC',
            $where,
        );
        $req = $this->Db->prepare($sql);
        $req->bindValue(':userid', $this->requester->userData['userid'], PDO::PARAM_INT);
        $this->Db->execute($req);
        return $this->addLaunchUrls($req->fetchAll());
    }

    #[Override]
    public function readOne(): array
    {
        if ($this->id === null) {
            throw new ResourceNotFoundException();
        }
        $enabledRestriction = $this->requester->isSysadmin() ? '' : ' AND h.enabled = 1';
        $sql = sprintf(
            'SELECT h.id, h.name, h.description, h.version, h.entrypoint, h.enabled,
                h.uploaded_by, h.created_at, h.updated_at,
                TRIM(CONCAT(u.firstname, " ", u.lastname)) AS uploaded_by_name,
                COALESCE(p.bookmarked, 0) AS bookmarked, COALESCE(p.hidden, 0) AS hidden
            FROM html_tools AS h
            LEFT JOIN users AS u ON (u.userid = h.uploaded_by)
            LEFT JOIN custom_html_tool_user_prefs AS p ON (p.tool_id = h.id AND p.users_id = :userid)
            WHERE h.id = :id%s',
            $enabledRestriction,
        );
        $req = $this->Db->prepare($sql);
        $req->bindValue(':userid', $this->requester->userData['userid'], PDO::PARAM_INT);
        $req->bindParam(':id', $this->id, PDO::PARAM_INT);
        $this->Db->execute($req);
        $tool = $req->fetch();
        if ($tool === false) {
            throw new ResourceNotFoundException();
        }
        return $this->addLaunchUrls(array($tool))[0];
    }

    #[Override]
    public function postAction(Action $action, array $reqBody): int
    {
        $this->requester->isSysadminOrExplode();
        $file = $reqBody['file'] ?? null;
        if (!$file instanceof UploadedFile || !$file->isValid()) {
            throw new ImproperActionException('Choose a valid HTML or ZIP tool package.');
        }
        if (($file->getSize() ?? 0) > self::MAX_ARCHIVE_BYTES) {
            throw new ImproperActionException('The HTML tool package is larger than 25 MB.');
        }

        $package = $this->inspectPackage($file);
        $name = $this->cleanText((string) ($reqBody['name'] ?? ''), 255)
            ?: $this->cleanText((string) ($package['manifest']['name'] ?? ''), 255)
            ?: $this->cleanText(pathinfo($file->getClientOriginalName(), PATHINFO_FILENAME), 255);
        if ($name === '') {
            throw new ImproperActionException('Give the HTML tool a name.');
        }
        $description = $this->cleanText((string) ($reqBody['description'] ?? ''), 2_000)
            ?: $this->cleanText((string) ($package['manifest']['description'] ?? ''), 2_000);
        $version = $this->cleanText((string) ($package['manifest']['version'] ?? ''), 64);

        if ($this->id !== null) {
            $this->readOne();
            $toolId = $this->id;
            $this->filesystem->deleteDirectory($this->getToolDirectory($toolId));
            $sql = 'UPDATE html_tools
                SET name = :name, description = :description, version = :version,
                    entrypoint = :entrypoint, uploaded_by = :uploadedBy
                WHERE id = :id';
            $req = $this->Db->prepare($sql);
            $req->bindParam(':id', $toolId, PDO::PARAM_INT);
        } else {
            $sql = 'INSERT INTO html_tools
                (name, description, version, entrypoint, enabled, uploaded_by)
                VALUES (:name, :description, :version, :entrypoint, 1, :uploadedBy)';
            $req = $this->Db->prepare($sql);
        }
        $req->bindValue(':name', $name);
        $req->bindValue(':description', $description);
        $req->bindValue(':version', $version);
        $req->bindValue(':entrypoint', $package['entrypoint']);
        $req->bindValue(':uploadedBy', $this->requester->getUserid(), PDO::PARAM_INT);
        $this->Db->execute($req);
        $toolId = $this->id ?? $this->Db->lastInsertId();

        try {
            $this->installPackage($file, $package, $toolId);
        } catch (Throwable $e) {
            $this->filesystem->deleteDirectory($this->getToolDirectory($toolId));
            if ($this->id === null) {
                $delete = $this->Db->prepare('DELETE FROM html_tools WHERE id = :id');
                $delete->bindValue(':id', $toolId, PDO::PARAM_INT);
                $this->Db->execute($delete);
            }
            throw new ImproperActionException('Could not install the HTML tool package.', previous: $e);
        }
        return $toolId;
    }

    #[Override]
    public function patch(Action $action, array $params): array
    {
        $tool = $this->readOne();
        // a user's own star and hide: any user, enabled tools only (readOne() does not give a disabled tool to a non-sysadmin)
        $ownKeys = array_intersect(array('bookmarked', 'hidden'), array_keys($params));
        if ($ownKeys !== array()) {
            if ((int) $tool['enabled'] !== 1) {
                throw new ResourceNotFoundException();
            }
            $this->saveUserPrefs($params, (int) $tool['bookmarked'], (int) $tool['hidden']);
            if (array_diff(array_keys($params), array('bookmarked', 'hidden', 'action')) === array()) {
                return $this->readOne();
            }
        }
        $this->requester->isSysadminOrExplode();
        if (!empty($params['update_to_bundled'])) {
            return $this->updateToBundled($tool);
        }
        $updates = array();
        $bindings = array();
        if (array_key_exists('name', $params)) {
            $name = $this->cleanText((string) $params['name'], 255);
            if ($name === '') {
                throw new ImproperActionException('The HTML tool name cannot be empty.');
            }
            $updates[] = 'name = :name';
            $bindings['name'] = $name;
        }
        if (array_key_exists('description', $params)) {
            $updates[] = 'description = :description';
            $bindings['description'] = $this->cleanText((string) $params['description'], 2_000);
        }
        if (array_key_exists('enabled', $params)) {
            $updates[] = 'enabled = :enabled';
            $bindings['enabled'] = (int) ((bool) $params['enabled']);
        }
        if ($updates === array()) {
            return $this->readOne();
        }
        $sql = sprintf('UPDATE html_tools SET %s WHERE id = :id', implode(', ', $updates));
        $req = $this->Db->prepare($sql);
        $req->bindValue(':id', $this->id, PDO::PARAM_INT);
        foreach ($bindings as $key => $value) {
            $req->bindValue(':' . $key, $value, $key === 'enabled' ? PDO::PARAM_INT : PDO::PARAM_STR);
        }
        $this->Db->execute($req);
        return $this->readOne();
    }

    /**
     * The bundled tools are put in the registry once, switched OFF: a sysadmin reads the HTML (Download in the admin list) and enables them.
     * Only a sysadmin triggers it, a tool the sysadmin deleted is not brought back, and a failure here never breaks the list.
     */
    private function seedBundled(): void
    {
        if (!$this->requester->isSysadmin()) {
            return;
        }
        foreach (self::BUNDLED as $key => $definition) {
            try {
                $claim = $this->Db->prepare('INSERT IGNORE INTO custom_html_tool_bundled (bundle_key) VALUES (:key)');
                $claim->bindValue(':key', $key);
                $this->Db->execute($claim);
                if ($claim->rowCount() === 0) {
                    continue;
                }
                $path = dirname(__DIR__) . '/html-tools-bundled/' . $definition['file'];
                try {
                    $file = new UploadedFile($path, $definition['file'], 'text/html', null, true);
                    $package = $this->inspectPackage($file);
                    $req = $this->Db->prepare(
                        'INSERT INTO html_tools (name, description, version, entrypoint, enabled, uploaded_by)
                        VALUES (:name, :description, :version, :entrypoint, 0, :uploadedBy)',
                    );
                    $req->bindValue(':name', $definition['name']);
                    $req->bindValue(':description', $definition['description']);
                    $req->bindValue(':version', '');
                    $req->bindValue(':entrypoint', $package['entrypoint']);
                    $req->bindValue(':uploadedBy', $this->requester->getUserid(), PDO::PARAM_INT);
                    $this->Db->execute($req);
                    $toolId = (int) $this->Db->lastInsertId();
                    try {
                        $this->installPackage($file, $package, $toolId);
                    } catch (Throwable $e) {
                        $this->filesystem->deleteDirectory($this->getToolDirectory($toolId));
                        $delete = $this->Db->prepare('DELETE FROM html_tools WHERE id = :id');
                        $delete->bindValue(':id', $toolId, PDO::PARAM_INT);
                        $this->Db->execute($delete);
                        throw $e;
                    }
                    $mark = $this->Db->prepare('UPDATE custom_html_tool_bundled SET tool_id = :id WHERE bundle_key = :key');
                    $mark->bindValue(':id', $toolId, PDO::PARAM_INT);
                    $mark->bindValue(':key', $key);
                    $this->Db->execute($mark);
                } catch (Throwable $e) {
                    // not installed: forget the claim so that the next opening of the list tries again
                    $release = $this->Db->prepare('DELETE FROM custom_html_tool_bundled WHERE bundle_key = :key');
                    $release->bindValue(':key', $key);
                    $this->Db->execute($release);
                }
            } catch (Throwable) {
                // the list is still shown
            }
        }
    }

    /** Writes this user's star and hide of the tool; both off removes the row. */
    private function saveUserPrefs(array $params, int $bookmarked, int $hidden): void
    {
        if (array_key_exists('bookmarked', $params)) {
            $bookmarked = (int) ((bool) $params['bookmarked']);
        }
        if (array_key_exists('hidden', $params)) {
            $hidden = (int) ((bool) $params['hidden']);
        }
        if ($bookmarked === 0 && $hidden === 0) {
            $req = $this->Db->prepare('DELETE FROM custom_html_tool_user_prefs WHERE users_id = :userid AND tool_id = :id');
        } else {
            $req = $this->Db->prepare(
                'INSERT INTO custom_html_tool_user_prefs (users_id, tool_id, bookmarked, hidden)
                VALUES (:userid, :id, :bookmarked, :hidden)
                ON DUPLICATE KEY UPDATE bookmarked = VALUES(bookmarked), hidden = VALUES(hidden)',
            );
            $req->bindValue(':bookmarked', $bookmarked, PDO::PARAM_INT);
            $req->bindValue(':hidden', $hidden, PDO::PARAM_INT);
        }
        $req->bindValue(':userid', $this->requester->userData['userid'], PDO::PARAM_INT);
        $req->bindValue(':id', $this->id, PDO::PARAM_INT);
        $this->Db->execute($req);
    }

    #[Override]
    public function destroy(): bool
    {
        $this->requester->isSysadminOrExplode();
        $this->readOne();
        $this->filesystem->deleteDirectory($this->getToolDirectory((int) $this->id));
        $sql = 'DELETE FROM html_tools WHERE id = :id';
        $req = $this->Db->prepare($sql);
        $req->bindParam(':id', $this->id, PDO::PARAM_INT);
        return $this->Db->execute($req);
    }

    public function getAssetStoragePath(string $assetPath): string
    {
        if ($this->id === null) {
            throw new ResourceNotFoundException();
        }
        return $this->getToolDirectory($this->id) . '/' . self::normalizePackagePath($assetPath);
    }

    public function getFilesystem(): Filesystem
    {
        return $this->filesystem;
    }

    public static function normalizePackagePath(string $path): string
    {
        $path = str_replace('\\', '/', trim($path));
        if ($path === '' || str_starts_with($path, '/') || preg_match('/[\x00-\x1F\x7F]/u', $path) === 1) {
            throw new ImproperActionException('Invalid HTML tool file path.');
        }
        $parts = explode('/', $path);
        foreach ($parts as $part) {
            if ($part === '' || $part === '.' || $part === '..') {
                throw new ImproperActionException('Invalid HTML tool file path.');
            }
        }
        $extension = strtolower(pathinfo($path, PATHINFO_EXTENSION));
        if (in_array($extension, self::BLOCKED_EXTENSIONS, true)) {
            throw new ImproperActionException('Executable server files are not allowed in HTML tools.');
        }
        return $path;
    }

    /** The key in BUNDLED of the tool a name belongs to ("Transfection Batch Calculator" and "... (bundled)" are the same tool), or null. */
    private function bundledKeyOf(string $name): ?string
    {
        $plain = static fn(string $n): string => strtolower(trim(str_replace('(bundled)', '', $n)));
        foreach (self::BUNDLED as $key => $definition) {
            if ($plain($name) === $plain($definition['name'])) {
                return $key;
            }
        }
        return null;
    }

    /**
     * Replaces the files of an installed tool by the version that ships with this build (src/html-tools-bundled/).
     * Id, name, description and the enabled switch are kept: only the HTML changes.
     */
    private function updateToBundled(array $tool): array
    {
        $key = $this->bundledKeyOf((string) $tool['name']);
        if ($key === null) {
            throw new ImproperActionException('This tool has no bundled version to update to.');
        }
        $definition = self::BUNDLED[$key];
        $path = dirname(__DIR__) . '/html-tools-bundled/' . $definition['file'];
        $file = new UploadedFile($path, $definition['file'], 'text/html', null, true);
        $package = $this->inspectPackage($file);
        $toolId = (int) $this->id;
        $directory = $this->getToolDirectory($toolId);
        // the shipped file was read and checked above; the old files go only now
        $this->filesystem->deleteDirectory($directory);
        try {
            $this->installPackage($file, $package, $toolId);
        } catch (Throwable $e) {
            throw new ImproperActionException('Could not update the HTML tool.', previous: $e);
        }
        $req = $this->Db->prepare('UPDATE html_tools SET entrypoint = :entrypoint WHERE id = :id');
        $req->bindValue(':entrypoint', $package['entrypoint']);
        $req->bindValue(':id', $toolId, PDO::PARAM_INT);
        $this->Db->execute($req);
        return $this->readOne();
    }

    private function addLaunchUrls(array $tools): array
    {
        foreach ($tools as &$tool) {
            $tool['enabled'] = (int) $tool['enabled'];
            $tool['bundled_key'] = $this->bundledKeyOf((string) $tool['name']);
            $tool['launch_url'] = sprintf(
                '/html-tools/%d/%s',
                (int) $tool['id'],
                implode('/', array_map('rawurlencode', explode('/', $tool['entrypoint']))),
            );
        }
        return $tools;
    }

    private function getToolDirectory(int $id): string
    {
        return sprintf('%s/%d', self::STORAGE_ROOT, $id);
    }

    /** @return array{kind: string, entrypoint: string, files: array<int, array{name: string, index: int, size: int}>, manifest: array} */
    private function inspectPackage(UploadedFile $file): array
    {
        $extension = strtolower($file->getClientOriginalExtension());
        if (in_array($extension, array('html', 'htm'), true)) {
            return array(
                'kind' => 'html',
                'entrypoint' => 'index.html',
                'files' => array(),
                'manifest' => array(),
            );
        }
        if ($extension !== 'zip') {
            throw new ImproperActionException('HTML tools must be an .html file or a .zip package.');
        }

        $zip = new ZipArchive();
        if ($zip->open($file->getPathname()) !== true) {
            throw new ImproperActionException('Could not open the ZIP tool package.');
        }
        try {
            $files = array();
            $htmlFiles = array();
            $manifestCandidates = array();
            for ($index = 0; $index < $zip->numFiles; $index++) {
                $stat = $zip->statIndex($index);
                if (!is_array($stat) || !is_string($stat['name'] ?? null)) {
                    throw new ImproperActionException('Could not inspect a file in the ZIP package.');
                }
                $rawName = $stat['name'];
                if (str_ends_with($rawName, '/')) {
                    continue;
                }
                $name = self::normalizePackagePath($rawName);
                $size = (int) ($stat['size'] ?? 0);
                $files[] = array('name' => $name, 'index' => $index, 'size' => $size);
                $baseName = strtolower(basename($name));
                if ($baseName === 'index.html' || $baseName === 'index.htm') {
                    $htmlFiles[] = $name;
                }
                if ($baseName === 'tool.json') {
                    $manifestCandidates[] = array('name' => $name, 'index' => $index, 'size' => $size);
                }
            }
            if ($files === array() || count($files) > self::MAX_FILES) {
                throw new ImproperActionException('The ZIP tool package must contain between 1 and 500 files.');
            }
            if (array_sum(array_column($files, 'size')) > self::MAX_EXPANDED_BYTES) {
                throw new ImproperActionException('The expanded HTML tool package is larger than 75 MB.');
            }
            if ($htmlFiles === array()) {
                throw new ImproperActionException('The ZIP tool package needs an index.html file.');
            }

            usort($manifestCandidates, static fn(array $a, array $b): int => substr_count($a['name'], '/') <=> substr_count($b['name'], '/'));
            $manifest = array();
            $manifestDirectory = '.';
            if ($manifestCandidates !== array()) {
                $candidate = $manifestCandidates[0];
                if ($candidate['size'] > self::MAX_MANIFEST_BYTES) {
                    throw new ImproperActionException('tool.json is larger than 64 KB.');
                }
                $manifestJson = $zip->getFromIndex($candidate['index']);
                try {
                    $decoded = json_decode((string) $manifestJson, true, 32, JSON_THROW_ON_ERROR);
                } catch (JsonException $e) {
                    throw new ImproperActionException('tool.json is not valid JSON.', previous: $e);
                }
                if (!is_array($decoded)) {
                    throw new ImproperActionException('tool.json must contain a JSON object.');
                }
                $manifest = $decoded;
                $manifestDirectory = dirname($candidate['name']);
            }

            $entrypoint = '';
            if (is_string($manifest['entrypoint'] ?? null) && trim($manifest['entrypoint']) !== '') {
                $entrypoint = self::normalizePackagePath(
                    ($manifestDirectory === '.' ? '' : $manifestDirectory . '/') . ltrim($manifest['entrypoint'], '/'),
                );
                if (!in_array($entrypoint, array_column($files, 'name'), true)) {
                    throw new ImproperActionException('The tool.json entrypoint does not exist in the ZIP package.');
                }
            } else {
                usort($htmlFiles, static fn(string $a, string $b): int => substr_count($a, '/') <=> substr_count($b, '/'));
                $entrypoint = $htmlFiles[0];
            }
            if (!in_array(strtolower(pathinfo($entrypoint, PATHINFO_EXTENSION)), array('html', 'htm'), true)) {
                throw new ImproperActionException('The HTML tool entrypoint must be an HTML file.');
            }
            return array('kind' => 'zip', 'entrypoint' => $entrypoint, 'files' => $files, 'manifest' => $manifest);
        } finally {
            $zip->close();
        }
    }

    private function installPackage(UploadedFile $file, array $package, int $toolId): void
    {
        $directory = $this->getToolDirectory($toolId);
        if ($package['kind'] === 'html') {
            $stream = fopen($file->getPathname(), 'rb');
            if ($stream === false) {
                throw new ImproperActionException('Could not read the HTML tool file.');
            }
            try {
                $this->filesystem->writeStream($directory . '/index.html', $stream);
            } finally {
                fclose($stream);
            }
            return;
        }

        $zip = new ZipArchive();
        if ($zip->open($file->getPathname()) !== true) {
            throw new ImproperActionException('Could not reopen the ZIP tool package.');
        }
        try {
            foreach ($package['files'] as $archiveFile) {
                $archiveName = $zip->getNameIndex($archiveFile['index']);
                if ($archiveName === false) {
                    throw new ImproperActionException('Could not locate a file in the ZIP tool package.');
                }
                $stream = $zip->getStream($archiveName);
                if ($stream === false) {
                    throw new ImproperActionException('Could not read a file from the ZIP tool package.');
                }
                try {
                    $this->filesystem->writeStream($directory . '/' . $archiveFile['name'], $stream);
                } finally {
                    fclose($stream);
                }
            }
        } finally {
            $zip->close();
        }
    }

    private function cleanText(string $value, int $maxLength): string
    {
        return trim(mb_substr($value, 0, $maxLength));
    }
}
