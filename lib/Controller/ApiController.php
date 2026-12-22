<?php

declare(strict_types=1);

namespace OCA\FormulaBase\Controller;

use OCA\FormulaBase\AppInfo\Application;
use OCA\FormulaBase\Db\CollectionEntity;
use OCA\FormulaBase\Db\CollectionMapper;
use OCA\FormulaBase\Db\FormulaEntity;
use OCA\FormulaBase\Db\FormulaMapper;
use OCA\FormulaBase\Db\HistoryEntity;
use OCA\FormulaBase\Db\HistoryMapper;
use OCA\FormulaBase\Db\ShareEntity;
use OCA\FormulaBase\Db\ShareMapper;
use OCA\FormulaBase\Service\FilesService;
use OCA\FormulaBase\Service\ForbiddenException;
use OCA\FormulaBase\Service\FormulaCompiler;
use OCA\FormulaBase\Service\FormulaVersionService;
use OCP\AppFramework\Db\DoesNotExistException;
use OCP\AppFramework\Http;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\DataDownloadResponse;
use OCP\AppFramework\Http\JSONResponse;
use OCP\Collaboration\Collaborators\ISearch;
use OCP\IConfig;
use OCP\IDBConnection;
use OCP\IGroupManager;
use OCP\IL10N;
use OCP\IRequest;
use OCP\ITempManager;
use OCP\IUserManager;
use OCP\IUserSession;
use OCP\L10N\IFactory;
use OCP\Share\IShare;

class ApiController extends Controller {
	/** Theme is an appearance mode only (matches RegiBase): follow Nextcloud, or force light/dark. */
	private const ALLOWED_THEMES = ['auto', 'light', 'dark'];
	/** A backup ZIP, and the data.json inside it, may be this big (bytes); both are held in memory (REVIEW 2026-10-04 中2). */
	private const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
	/** The icon and colour columns are 16 characters wide; longer values were a 500 (REVIEW 2026-10-04 低7). */
	private const ICON_LENGTH = 16;
	private const DEFAULT_ICON = '🧮';
	private const DEFAULT_COLOR = '#2563eb';

	// recipient permission ranks; the owner is implicitly above all of these.
	public const PERM_VIEW = 'view';
	public const PERM_EDIT = 'edit';
	public const PERM_DELETE = 'delete';
	private const PERM_RANK = ['view' => 1, 'edit' => 2, 'delete' => 3];

	public function __construct(
		IRequest $request,
		private IUserSession $userSession,
		private IConfig $config,
		private IL10N $l,
		private ITempManager $tempManager,
		private IUserManager $userManager,
		private CollectionMapper $collections,
		private FormulaMapper $formulas,
		private HistoryMapper $historyMapper,
		private ShareMapper $shares,
		private IFactory $l10nFactory,
		private FilesService $files,
		private FormulaCompiler $compiler,
		private FormulaVersionService $versions,
		private ISearch $collaboratorSearch,
		private IGroupManager $groupManager,
		private IDBConnection $db,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	/* ---- collection fields, cut to what the columns hold ---- */

	private function cleanName(string $name): string {
		return mb_substr(trim($name), 0, 255);
	}

	private function cleanIcon(string $icon): string {
		$icon = trim($icon);
		return $icon === '' ? self::DEFAULT_ICON : mb_substr($icon, 0, self::ICON_LENGTH);
	}

	/** A colour is a hex value (#rgb … #rrggbbaa) as the picker gives it; anything else is the default. */
	private function cleanColor(string $color): string {
		$color = trim($color);
		return preg_match('/^#[0-9a-fA-F]{3,8}$/', $color) ? $color : self::DEFAULT_COLOR;
	}

	/** Language codes for which we ship an l10n/<code>.json bundle. */
	private function languageCodes(): array {
		$out = [];
		foreach (glob(__DIR__ . '/../../l10n/*.json') ?: [] as $p) {
			$out[] = basename($p, '.json');
		}
		return $out;
	}

	/**
	 * The FormulaBase language setting. The European Portuguese strings were shipped as
	 * "pt" until 2026-09, the Chinese as "zh" until 2026-10; a stored "pt" now means "pt_PT"
	 * and a stored "zh" "zh_CN" (Application::OLD_LANGUAGES).
	 */
	private function userLanguage(string $uid): string {
		$lang = $this->config->getUserValue($uid, Application::APP_ID, 'language', 'auto');
		return Application::OLD_LANGUAGES[$lang] ?? $lang;
	}

	/** Available UI languages as [{code, name}], name being the endonym. */
	private function availableLanguages(): array {
		$names = [
			'en' => 'English', 'ja' => '日本語', 'zh_CN' => '简体中文', 'es' => 'Español',
			'fr' => 'Français', 'de' => 'Deutsch', 'ru' => 'Русский', 'pt_PT' => 'Português (Portugal)', 'pt_BR' => 'Português (Brasil)',
			'ar' => 'العربية', 'hi' => 'हिन्दी', 'ko' => '한국어', 'it' => 'Italiano',
			'uk' => 'Українська', 'pl' => 'Polski', 'cs' => 'Čeština', 'tr' => 'Türkçe', 'fa' => 'فارسی',
			'id' => 'Bahasa Indonesia', 'th' => 'ไทย', 'vi' => 'Tiếng Việt',
		];
		// The 'auto' option is rendered explicitly in the template (matches RegiBase),
		// so this list contains only the shipped concrete languages.
		$out = [];
		foreach ($this->languageCodes() as $c) {
			if (isset(Application::OLD_LANGUAGES[$c])) {
				continue; // l10n/zh.json: the same strings as zh_CN, kept for the browser fallback
			}
			$out[] = ['code' => $c, 'name' => $names[$c] ?? $c];
		}
		return $out;
	}

	private function settingsPayload(string $uid): array {
		return [
			'theme' => $this->config->getUserValue($uid, Application::APP_ID, 'theme', 'auto'),
			'language' => $this->userLanguage($uid),
			'languages' => $this->availableLanguages(),
			// Default Files-relative folder for "save formula" exports; '' = the Nextcloud root.
			'export_folder' => $this->config->getUserValue($uid, Application::APP_ID, 'export_folder', ''),
			// Width of the calculation-steps side panel, as a percentage of the content area
			// (20-50); set from Settings or by dragging the panel's boundary directly.
			'steps_width_pct' => (int)$this->config->getUserValue($uid, Application::APP_ID, 'steps_width_pct', '30'),
			// How many versions of a formula are kept beside it, and when one is
			// taken: every edit, or only the ones the writer asks for.
			'version_keep' => $this->versions->keep($uid),
			'version_when' => $this->versions->when($uid),
			// Templates this user chose not to see (Settings → Template settings).
			'tpl_hidden' => $this->tplHidden($uid),
			// Width of the AI assistant's column: pixels (240-1200) or a percentage of the
			// window (15-60), as EditBase keeps the widths of its bars.
			'ai_width' => $this->config->getUserValue($uid, Application::APP_ID, 'ai_width', '500px'),
		];
	}

	/** @return array{groups: list<string>, subs: list<string>, names: list<string>} */
	private function tplHidden(string $uid): array {
		$v = json_decode($this->config->getUserValue($uid, Application::APP_ID, 'tpl_hidden', ''), true);
		$out = ['groups' => [], 'subs' => [], 'names' => []];
		foreach ($out as $k => $_) {
			if (is_array($v) && isset($v[$k]) && is_array($v[$k])) {
				$out[$k] = array_values(array_filter($v[$k], 'is_string'));
			}
		}
		return $out;
	}

	#[NoAdminRequired]
	public function getSettings(): JSONResponse {
		return new JSONResponse($this->settingsPayload($this->uid()));
	}

	#[NoAdminRequired]
	public function updateSettings(): JSONResponse {
		$uid = $this->uid();
		$params = $this->request->getParams();
		if (array_key_exists('theme', $params)) {
			$theme = (string)$params['theme'];
			if (in_array($theme, self::ALLOWED_THEMES, true)) {
				$this->config->setUserValue($uid, Application::APP_ID, 'theme', $theme);
			}
		}
		if (array_key_exists('language', $params)) {
			$lang = (string)$params['language'];
			$lang = Application::OLD_LANGUAGES[$lang] ?? $lang;
			if ($lang === 'auto' || in_array($lang, $this->languageCodes(), true)) {
				$this->config->setUserValue($uid, Application::APP_ID, 'language', $lang);
			}
		}
		if (array_key_exists('export_folder', $params)) {
			$folder = trim(str_replace('\\', '/', (string)$params['export_folder']), '/');
			$this->config->setUserValue($uid, Application::APP_ID, 'export_folder', $folder);
		}
		if (array_key_exists('steps_width_pct', $params) && is_numeric($params['steps_width_pct'])) {
			$pct = (int)max(20, min(50, (float)$params['steps_width_pct']));
			$this->config->setUserValue($uid, Application::APP_ID, 'steps_width_pct', (string)$pct);
		}
		if (array_key_exists('tpl_hidden', $params)) {
			$v = $params['tpl_hidden'];
			if (is_string($v)) {
				$v = json_decode($v, true);
			}
			$clean = ['groups' => [], 'subs' => [], 'names' => []];
			foreach ($clean as $k => $_) {
				foreach ((is_array($v) && isset($v[$k]) && is_array($v[$k])) ? $v[$k] : [] as $x) {
					if (is_string($x) && $x !== '' && mb_strlen($x) <= 300) {
						$clean[$k][] = $x;
					}
				}
				$clean[$k] = array_values(array_unique($clean[$k]));
			}
			$json = json_encode($clean, JSON_UNESCAPED_UNICODE);
			if (strlen($json) > 60000) {
				return new JSONResponse(['error' => 'too many hidden templates'], Http::STATUS_BAD_REQUEST);
			}
			$this->config->setUserValue($uid, Application::APP_ID, 'tpl_hidden', $json);
		}
		if (array_key_exists('version_keep', $params)) {
			$this->versions->setKeep($uid, (int)$params['version_keep']);
		}
		if (array_key_exists('ai_width', $params)) {
			$w = $params['ai_width'];
			if (is_string($w) && preg_match('/^(\d{1,4}(?:\.\d{1,2})?)(px|%)$/', $w, $m)) {
				$n = (float)$m[1];
				if (($m[2] === 'px' && $n >= 240 && $n <= 1200) || ($m[2] === '%' && $n >= 15 && $n <= 60)) {
					$this->config->setUserValue($uid, Application::APP_ID, 'ai_width', $w);
				}
			}
		}
		if (array_key_exists('version_when', $params)) {
			$when = (string)$params['version_when'];
			if (in_array($when, ['manual', 'auto'], true)) {
				$this->versions->setWhen($uid, $when);
			}
		}
		return new JSONResponse($this->settingsPayload($uid));
	}

	/** Return the raw translation map for a shipped language (for in-app language override). */
	#[NoAdminRequired]
	public function getI18n(string $lang): JSONResponse {
		if (!in_array($lang, $this->languageCodes(), true)) {
			return new JSONResponse(['error' => 'unknown language'], Http::STATUS_NOT_FOUND);
		}
		$base = realpath(__DIR__ . '/../../l10n');
		$path = realpath(__DIR__ . '/../../l10n/' . $lang . '.json');
		if ($path === false || $base === false || strpos($path, $base) !== 0) {
			return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
		}
		$data = json_decode((string)file_get_contents($path), true);
		return new JSONResponse(['translations' => $data['translations'] ?? []]);
	}

	/**
	 * The full Unicode 14.0 emoji set for the icon picker, plus the CLDR names and
	 * keywords in $lang so the picker can be searched in the user's own language.
	 * Fetched lazily (only when the picker is first opened) — it is ~150 KB.
	 * 'auto' follows the Nextcloud language; anything unknown falls back to English.
	 */
	#[NoAdminRequired]
	public function getEmoji(string $lang = 'auto'): JSONResponse {
		if (!in_array($lang, $this->languageCodes(), true)) {
			$lang = substr($this->l10nFactory->findLanguage(Application::APP_ID), 0, 2);
		}
		$base = realpath(__DIR__ . '/../../data/emoji');
		if ($base === false) {
			return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
		}
		$names = realpath($base . '/' . $lang . '.json');
		if ($names === false) {
			// the emoji names exist per language, not per region (zh_CN → zh, pt_PT → pt)
			$names = realpath($base . '/' . substr($lang, 0, 2) . '.json');
		}
		if ($names === false || strpos($names, $base) !== 0) {
			$names = $base . '/en.json';
		}
		$list = json_decode((string)file_get_contents($base . '/list.json'), true);
		return new JSONResponse([
			'version' => $list['version'] ?? '',
			'groups' => $list['groups'] ?? [],
			'names' => json_decode((string)file_get_contents($names), true) ?: [],
		]);
	}

	/**
	 * Formula templates (~3000 famous formulas) are not shipped in the JS bundle — the
	 * picker loads a lightweight search index once, then each genre's full body (with
	 * description/notes) only when that genre is expanded. See data/templates/.
	 */
	private function templatesDataDir(): string {
		return __DIR__ . '/../../data/templates';
	}

	/** Lightweight index: {name, cat, expression, variables:[{key,label,default}]} for every template. */
	#[NoAdminRequired]
	public function templatesIndex(): JSONResponse {
		$path = $this->templatesDataDir() . '/index.json';
		$data = json_decode((string)@file_get_contents($path), true);
		return new JSONResponse($data ?? []);
	}

	/** Full template bodies for one category, resolved via manifest.json (exact-name lookup, no path building from input). */
	#[NoAdminRequired]
	public function templatesCat(string $cat): JSONResponse {
		$dir = $this->templatesDataDir();
		$manifest = json_decode((string)@file_get_contents($dir . '/manifest.json'), true);
		if (!is_array($manifest) || !isset($manifest[$cat])) {
			return new JSONResponse(['error' => 'unknown category'], Http::STATUS_NOT_FOUND);
		}
		$base = realpath($dir);
		$path = realpath($dir . '/' . $manifest[$cat]);
		if ($path === false || $base === false || strpos($path, $base) !== 0) {
			return new JSONResponse(['error' => 'not found'], Http::STATUS_NOT_FOUND);
		}
		$data = json_decode((string)file_get_contents($path), true);
		return new JSONResponse($data ?? []);
	}

	private function uid(): string {
		$u = $this->userSession->getUser();
		return $u ? $u->getUID() : '';
	}

	private function now(): string {
		return gmdate('Y-m-d\TH:i:s\Z');
	}

	/** Ensure the collection exists and belongs to the current user (owner only). */
	private function ownedCollection(int $id): ?CollectionEntity {
		try {
			return $this->collections->findForUser($id, $this->uid());
		} catch (DoesNotExistException $e) {
			return null;
		}
	}

	private function forbidden(): JSONResponse {
		return new JSONResponse(['error' => $this->l->t('You do not have permission to do that')], Http::STATUS_FORBIDDEN);
	}

	private function displayName(string $uid): string {
		$u = $this->userManager->get($uid);
		return $u ? $u->getDisplayName() : $uid;
	}

	/**
	 * Resolve access to a collection for the current user.
	 * @return array{0: CollectionEntity, 1: string, 2: bool, 3: ?ShareEntity} [collection, perm, isOwner, share]
	 * @throws DoesNotExistException when the user has no access at all
	 */
	private function resolve(int $id): array {
		$uid = $this->uid();
		try {
			$c = $this->collections->findForUser($id, $uid);
			return [$c, 'owner', true, null];
		} catch (DoesNotExistException $e) {
			// fall through: maybe it is shared to this user
		}
		$share = $this->shares->findOne($id, $uid);
		if ($share === null) {
			throw new DoesNotExistException('no access to collection');
		}
		return [$this->collections->findById($id), $share->getPerm(), false, $share];
	}

	/**
	 * Resolve and enforce that the current user has at least the $min permission.
	 * @throws ForbiddenException when access exists but the level is too low
	 * @throws DoesNotExistException when there is no access
	 */
	private function require(int $id, string $min): array {
		$res = $this->resolve($id);
		[, $perm, $isOwner] = $res;
		if (!$isOwner) {
			$have = self::PERM_RANK[$perm] ?? 0;
			$need = self::PERM_RANK[$min] ?? 99;
			if ($have < $need) {
				throw new ForbiddenException('permission denied');
			}
		}
		return $res;
	}

	/** Add sharing flags (is_owner/perm/shared_*) to a serialized collection. */
	private function decorateShare(array $j, bool $isOwner, ?ShareEntity $share): array {
		$cid = (int)$j['id'];
		if ($isOwner) {
			$sharedByMe = $this->shares->collectionIsShared($cid);
			$j['is_owner'] = true;
			$j['perm'] = 'owner';
			$j['shared'] = $sharedByMe;
			$j['shared_by_me'] = $sharedByMe;
			$j['shared_with_me'] = false;
		} else {
			$j['is_owner'] = false;
			$j['perm'] = $share->getPerm();
			$j['shared'] = true;
			$j['shared_by_me'] = false;
			$j['shared_with_me'] = true;
			$j['owner_uid'] = $share->getOwnerUid();
		}
		return $j;
	}

	#[NoAdminRequired]
	public function collections(): JSONResponse {
		$uid = $this->uid();
		$out = [];
		foreach ($this->collections->findAllForUser($uid) as $c) {
			$out[] = $this->decorateShare($c->jsonSerialize(), true, null);
		}
		// collections other users have shared with me
		foreach ($this->shares->findForRecipient($uid) as $share) {
			try {
				$c = $this->collections->findById((int)$share->getCollectionId());
			} catch (DoesNotExistException $e) {
				continue; // stale share whose collection was deleted
			}
			$out[] = $this->decorateShare($c->jsonSerialize(), false, $share);
		}
		return new JSONResponse($out);
	}

	#[NoAdminRequired]
	public function createCollection(): JSONResponse {
		$name = trim((string)$this->request->getParam('name', ''));
		if ($name === '') {
			return new JSONResponse(['error' => 'Name is required'], Http::STATUS_BAD_REQUEST);
		}
		$c = new CollectionEntity();
		$c->setUserId($this->uid());
		$c->setName($this->cleanName($name));
		$c->setIcon($this->cleanIcon((string)$this->request->getParam('icon', self::DEFAULT_ICON)));
		$c->setColor($this->cleanColor((string)$this->request->getParam('color', self::DEFAULT_COLOR)));
		$c->setDescription(mb_substr((string)$this->request->getParam('description', ''), 0, 2000));
		$c->setSort($this->collections->maxSort($this->uid()) + 1);
		$c->setCreatedAt($this->now());
		$c->setUpdatedAt($this->now());
		return new JSONResponse($this->collections->insert($c)->jsonSerialize());
	}

	#[NoAdminRequired]
	public function updateCollection(int $id): JSONResponse {
		try {
			// editing collection settings needs ownership or the 'delete' recipient level
			[$c, , $isOwner, $share] = $this->require($id, self::PERM_DELETE);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$clean = [
			'name' => fn (string $v) => $this->cleanName($v),
			'icon' => fn (string $v) => $this->cleanIcon($v),
			'color' => fn (string $v) => $this->cleanColor($v),
			'description' => fn (string $v) => mb_substr($v, 0, 2000),
		];
		foreach (['name' => 'setName', 'icon' => 'setIcon', 'color' => 'setColor', 'description' => 'setDescription'] as $p => $setter) {
			$v = $this->request->getParam($p, null);
			if ($v !== null) {
				$c->$setter($clean[$p]((string)$v));
			}
		}
		$sort = $this->request->getParam('sort', null);
		if ($sort !== null) {
			$c->setSort((int)$sort);
		}
		$c->setUpdatedAt($this->now());
		return new JSONResponse($this->decorateShare($this->collections->update($c)->jsonSerialize(), $isOwner, $share));
	}

	#[NoAdminRequired]
	public function deleteCollection(int $id): JSONResponse {
		// only the owner can delete a collection
		$c = $this->ownedCollection($id);
		if (!$c) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$this->shares->deleteForCollection($id);
		$this->historyMapper->deleteForCollection($id);
		$this->versions->dropMany(array_map(fn ($f) => (int)$f->getId(), $this->formulas->findForCollection($id)));
		$this->formulas->deleteForCollection($id);
		$this->collections->delete($c);
		return new JSONResponse(['ok' => true]);
	}

	/**
	 * Export a collection's formulas as an OpenDocument Spreadsheet (.ods).
	 * The file is hand-built with the core ZipArchive (no external library), matching
	 * RegiBase's dependency-free export approach, and streamed back as a download.
	 */
	#[NoAdminRequired]
	public function exportCollection(int $id): DataDownloadResponse|JSONResponse {
		try {
			[$c] = $this->resolve($id); // any access level may export
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$formulas = $this->formulas->findForCollection($id);
		$content = $this->buildOds($c, $formulas);
		$base = $this->sanitizeFilename($c->getName()) ?: 'collection';
		return new DataDownloadResponse(
			$content,
			$base . '.ods',
			'application/vnd.oasis.opendocument.spreadsheet'
		);
	}

	/** List a Files folder for the app's own folder picker (used by the export-to-Files flow). */
	#[NoAdminRequired]
	public function browseFiles(): JSONResponse {
		$path = (string)$this->request->getParam('path', '');
		$listing = $this->files->browse($this->uid(), $path);
		if ($listing === null) {
			return new JSONResponse(['error' => $this->l->t('Could not open the folder')], Http::STATUS_NOT_FOUND);
		}
		return new JSONResponse($listing);
	}

	/**
	 * Save a formula into the user's Files in ONE chosen format: the client-built Markdown
	 * trace (.md), a real calculable OpenDocument Spreadsheet (.ods — variable values in
	 * editable cells, the result cell a live table:formula compiled by FormulaCompiler), or
	 * an OpenDocument report (.odt) with the same content laid out as text. ODS/ODT embed the
	 * client-rendered formula image, and (if $steps is non-empty) the calculation trace.
	 *
	 * Normally the file is auto-named into $folder (collision-safe). If the caller picked an
	 * EXISTING file (`target`), it's overwritten or appended to instead.
	 */
	#[NoAdminRequired]
	public function exportFormula(int $id): JSONResponse {
		$f = $this->resolvedFormula($id);
		if (!$f) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$format = (string)$this->request->getParam('format', 'md');
		if (!in_array($format, ['md', 'ods', 'odt'], true)) {
			$format = 'md';
		}
		$content = (string)$this->request->getParam('content', '');
		$values = $this->request->getParam('values', []);
		if (!is_array($values)) {
			$values = [];
		}
		$image = (string)$this->request->getParam('image', '');
		$imgW = (int)$this->request->getParam('imageWidth', 0);
		$imgH = (int)$this->request->getParam('imageHeight', 0);
		$steps = $this->request->getParam('steps', []);
		$steps = is_array($steps) ? array_map('strval', array_values($steps)) : [];
		if ($format === 'md' && trim($content) === '') {
			return new JSONResponse(['error' => $this->l->t('Nothing to export')], Http::STATUS_BAD_REQUEST);
		}

		$folder = (string)$this->request->getParam('folder', '');
		$filename = $this->sanitizeFilename((string)$this->request->getParam('filename', ''));
		if ($filename === '') {
			$filename = $this->sanitizeFilename($f->getName()) ?: 'formula';
		}

		$target = $this->request->getParam('target', null);
		$targetPath = is_array($target) ? (string)($target['path'] ?? '') : '';
		$targetMode = is_array($target) ? (string)($target['mode'] ?? '') : '';
		if (!in_array($targetMode, ['overwrite', 'append'], true)) {
			$targetMode = '';
		}

		$uid = $this->uid();
		try {
			if ($format === 'md') {
				$bytes = $content;
				if ($targetMode === 'append') {
					$existing = $this->files->readFile($uid, $targetPath);
					if ($existing === null) {
						throw new \RuntimeException('File not found');
					}
					$bytes = rtrim($existing) . "\n\n---\n\n" . $content;
				}
			} elseif ($format === 'ods') {
				if ($targetMode === 'append') {
					$existing = $this->files->readFile($uid, $targetPath);
					if ($existing === null) {
						throw new \RuntimeException('File not found');
					}
					// The rows go below what the sheet already holds, so the cell references
					// and the image's position start there, not at the top of the sheet.
					$bytes = $this->appendIntoOdf(
						$existing,
						'ods',
						function (string $imgHref, array $layout) use ($f, $values, $image, $steps, $imgW, $imgH): array {
							$data = $this->odsCalcData($f, $values, $layout['rows'] + $this->odsFirstVarRow($image !== '', $imgW, $imgH));
							return $this->odsRowsXml($f, $data, $imgHref, $imgHref !== '', $steps, $imgW, $imgH, $layout['heightCm'] + 0.1);
						},
						$image
					);
				} else {
					$bytes = $this->buildCalcOds($f, $values, $image, $steps, $imgW, $imgH);
				}
			} else { // odt
				if ($targetMode === 'append') {
					$existing = $this->files->readFile($uid, $targetPath);
					if ($existing === null) {
						throw new \RuntimeException('File not found');
					}
					$bytes = $this->appendIntoOdf(
						$existing,
						'odt',
						fn (string $imgHref, array $layout) => $this->odtBodyXml($f, $values, $imgHref, $imgHref !== '', $steps, $imgW, $imgH),
						$image
					);
				} else {
					$bytes = $this->buildCalcOdt($f, $values, $image, $steps, $imgW, $imgH);
				}
			}

			if ($targetMode !== '') {
				$saved = $this->files->overwriteFile($uid, $targetPath, $bytes);
			} else {
				$saved = $this->files->saveFile($uid, $folder, $filename . '.' . $format, $bytes);
			}
		} catch (\RuntimeException $e) {
			return new JSONResponse(['error' => $this->l->t($e->getMessage())], Http::STATUS_BAD_REQUEST);
		} catch (\Throwable $e) {
			// Anything else a formula can make go wrong (a nesting too deep for the
			// engine, an arithmetic error) is the formula's fault, not the server's:
			// it answers 400, not 500 (REVIEW P1).
			return new JSONResponse(['error' => $this->l->t('The formula could not be calculated.')], Http::STATUS_BAD_REQUEST);
		}

		return new JSONResponse($saved);
	}

	/** Strip path/reserved characters so the value is safe as a download filename. */
	private function sanitizeFilename(string $name): string {
		$name = str_replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|', "\0", "\r", "\n"], ' ', $name);
		$name = trim(preg_replace('/\s+/u', ' ', $name) ?? '');
		return mb_substr($name, 0, 120);
	}

	private function mlEsc(string $s): string {
		return htmlspecialchars($s, ENT_QUOTES | ENT_XML1, 'UTF-8');
	}

	/** One ODS cell containing the given lines of text (each becomes a <text:p>). */
	private function odsTextCell(array $lines): string {
		$paras = '';
		foreach ($lines as $line) {
			$line = (string)$line;
			if ($line === '') {
				continue;
			}
			$paras .= '<text:p>' . $this->mlEsc($line) . '</text:p>';
		}
		return '<table:table-cell office:value-type="string">' . $paras . '</table:table-cell>';
	}

	/** One ODS cell holding a number. */
	private function odsNumberCell(float $value): string {
		$v = $this->odsNumFmt($value);
		return '<table:table-cell office:value-type="float" office:value="' . $this->mlEsc($v) . '">'
			. '<text:p>' . $this->mlEsc($this->odsNumText($value)) . '</text:p></table:table-cell>';
	}

	/** Render a formula's variable list as human-readable lines. */
	private function variableLines(array $vars): array {
		$lines = [];
		foreach ($vars as $v) {
			if (!is_array($v)) {
				continue;
			}
			$key = trim((string)($v['key'] ?? ''));
			$label = trim((string)($v['label'] ?? ''));
			$unit = trim((string)($v['unit'] ?? ''));
			$default = trim((string)($v['default'] ?? ''));
			if ($key === '' && $label === '') {
				continue;
			}
			$head = $label !== '' && $label !== $key ? ($label . ' (' . $key . ')') : ($key !== '' ? $key : $label);
			$extra = [];
			if ($default !== '') {
				$extra[] = '= ' . $default;
			}
			if ($unit !== '') {
				$extra[] = $unit;
			}
			$lines[] = $extra ? ($head . '  ' . implode(' ', $extra)) : $head;
		}
		return $lines;
	}

	/**
	 * Build a minimal, valid .ods (a ZIP of mimetype + content.xml + manifest + styles).
	 * The sheet lists one row per formula.
	 *
	 * @param FormulaEntity[] $formulas
	 */
	private function buildOds(CollectionEntity $c, array $formulas): string {
		$headers = [
			$this->l->t('Name'),
			$this->l->t('Expression'),
			$this->l->t('Variables'),
			$this->l->t('Result unit'),
			$this->l->t('Decimals'),
			$this->l->t('Notes'),
		];

		$rows = '';
		// Header row (bold style).
		$hcells = '';
		foreach ($headers as $h) {
			$hcells .= '<table:table-cell table:style-name="ceHead" office:value-type="string"><text:p>'
				. $this->mlEsc($h) . '</text:p></table:table-cell>';
		}
		$rows .= '<table:table-row>' . $hcells . '</table:table-row>';

		foreach ($formulas as $f) {
			$vars = json_decode((string)$f->getVariables(), true);
			$varLines = is_array($vars) ? $this->variableLines($vars) : [];
			$cells = ''
				. $this->odsTextCell([$f->getName()])
				. $this->odsTextCell([$f->getExpression()])
				. $this->odsTextCell($varLines)
				. $this->odsTextCell([(string)$f->getResultUnit()])
				. $this->odsNumberCell((float)$f->getDecimals())
				. $this->odsTextCell(preg_split('/\r\n|\r|\n/', (string)$f->getNotes()) ?: []);
			$rows .= '<table:table-row>' . $cells . '</table:table-row>';
		}

		$sheetName = $this->sanitizeFilename($c->getName());
		// ODS table names cannot contain ' or the chars we already stripped; keep it non-empty.
		$sheetName = str_replace("'", ' ', $sheetName);
		if ($sheetName === '') {
			$sheetName = 'Sheet1';
		}

		$content = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-content'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
			. ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"'
			. ' office:version="1.2">'
			. '<office:automatic-styles>'
			. '<style:style style:name="ceHead" style:family="table-cell">'
			. '<style:text-properties fo:font-weight="bold"/></style:style>'
			. '</office:automatic-styles>'
			. '<office:body><office:spreadsheet>'
			. '<table:table table:name="' . $this->mlEsc($sheetName) . '">'
			. '<table:table-column table:number-columns-repeated="6"/>'
			. $rows
			. '</table:table>'
			. '</office:spreadsheet></office:body></office:document-content>';

		$manifest = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
			. '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>'
			. '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>'
			. '</manifest:manifest>';

		$styles = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-styles'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' office:version="1.2"><office:styles/></office:document-styles>';

		$meta = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-meta'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"'
			. ' office:version="1.2"><office:meta>'
			. '<meta:generator>FormulaBase</meta:generator>'
			. '</office:meta></office:document-meta>';

		$tmp = $this->tempManager->getTemporaryFile('.ods');
		$zip = new \ZipArchive();
		$zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
		// The 'mimetype' entry must be first and stored uncompressed per the ODF spec.
		$zip->addFromString('mimetype', 'application/vnd.oasis.opendocument.spreadsheet');
		$zip->setCompressionName('mimetype', \ZipArchive::CM_STORE);
		$zip->addFromString('content.xml', $content);
		$zip->addFromString('styles.xml', $styles);
		$zip->addFromString('meta.xml', $meta);
		$zip->addFromString('META-INF/manifest.xml', $manifest);
		$zip->close();
		$bytes = (string)file_get_contents($tmp);
		@unlink($tmp);
		return $bytes;
	}

	/**
	 * Resolve a formula's variables/cell-map/scope/compiled-formula/cached-value, shared by
	 * both the fresh-document and append-into-existing-document ODS builders.
	 * @param array<string,mixed> $values variable key => current numeric value (from the app)
	 * @return array{vars:array,cellMap:array<string,string>,scope:array<string,mixed>,formulaOdf:string,cachedValue:mixed,fixed:bool}
	 * @throws \RuntimeException on a malformed expression
	 */
	/**
	 * Number of blank spacer rows odsRowsXml() reserves above the data rows when embedding the
	 * formula image (the <table:shapes> floats over these at an absolute position). Factored out
	 * so callers can compute where the variable rows actually start before building the cell map.
	 */
	private function odsImageSpacerRows(int $imgW, int $imgH): int {
		[, $frameH] = $this->imageFrameSize($imgW, $imgH);
		$hCm = (float)str_replace('cm', '', $frameH);
		return (int)max(1, min(60, ceil($hCm / 0.45) + 1));
	}

	/**
	 * The 1-indexed row the first variable row starts at: row 1..N are the image spacer rows (or
	 * just the title row if there's no image), then the expression row, then the header row.
	 */
	private function odsFirstVarRow(bool $hasImage, int $imgW, int $imgH): int {
		return $hasImage ? $this->odsImageSpacerRows($imgW, $imgH) + 3 : 4;
	}

	/**
	 * One variable's value for an export: the value sent from the app, else its default. Number
	 * variables stay plain numbers (0 when unreadable, as before); list, matrix and complex ones are
	 * read from their text the same way the app reads them.
	 */
	private function inputValue(array $v, mixed $raw): mixed {
		if (FormulaCompiler::variableKind($v) === 'number') {
			if (is_numeric($raw)) {
				return (float)$raw;
			}
			return is_numeric($v['default'] ?? null) ? (float)$v['default'] : 0.0;
		}
		$text = is_string($raw) && trim($raw) !== '' ? $raw : (string)($v['default'] ?? '');
		return $this->compiler->parseValue($text);
	}

	private function odsCalcData(FormulaEntity $f, array $values, int $firstRow): array {
		$vars = json_decode((string)$f->getVariables(), true);
		$vars = is_array($vars) ? array_values(array_filter($vars, 'is_array')) : [];

		$cellMap = [];
		$defaults = [];
		// Count the rows odsRowsXml() actually writes (one per variable with a key), not
		// the position in the list: a variable with no key gets no row, and counting it
		// sent every later variable's reference one row too far down.
		$row = 0;
		foreach ($vars as $v) {
			$key = trim((string)($v['key'] ?? ''));
			if ($key === '') {
				continue;
			}
			$cellMap[$key] = 'B' . ($firstRow + $row);
			$row++;
			$defaults[$key] = $v;
		}

		$ast = $this->compiler->parse($f->getExpression());
		$scope = [];
		foreach ($cellMap as $key => $addr) {
			$scope[$key] = $this->inputValue($defaults[$key], $values[$key] ?? null);
		}
		// the scope lets calls with no spreadsheet function (isprime, Σ, …) be written as their value
		$formulaOdf = $this->compiler->toOdf($ast, $cellMap, $scope);
		$fixed = $this->compiler->odfHasFixedValue();
		$cachedValue = 0.0;
		try {
			$cachedValue = $this->compiler->evaluate($ast, $scope);
			if (is_float($cachedValue) && !is_finite($cachedValue)) {
				$cachedValue = 0.0;
			}
		} catch (\Throwable $e) {
			// leave the cached value at 0; the real table:formula will still recompute on open
		}
		return ['vars' => $vars, 'cellMap' => $cellMap, 'scope' => $scope, 'formulaOdf' => $formulaOdf, 'cachedValue' => $cachedValue, 'fixed' => $fixed];
	}

	/**
	 * The physical size to draw the embedded formula image's ODF frame at, from its actual pixel
	 * dimensions. Without this the frame was a fixed 10cm x 3cm box — fine for a short formula,
	 * but the client's canvas image now varies hugely in aspect ratio (one term vs. Heron's
	 * nested fractions), so a fixed box either squashed a wide image or stranded a small one in
	 * empty space. The client renders at 2x pixel density, so pixels are treated as 192 DPI.
	 * @return array{0: string, 1: string} [width, height], each like "12.34cm"
	 */
	private function imageFrameSize(int $pxW, int $pxH): array {
		if ($pxW <= 0 || $pxH <= 0) {
			return ['10cm', '3cm'];
		}
		$dpi = 192.0;
		$wCm = $pxW / $dpi * 2.54;
		$hCm = $pxH / $dpi * 2.54;
		$maxW = 16.0; // stay inside a normal page width regardless of source resolution
		if ($wCm > $maxW) {
			$hCm *= $maxW / $wCm;
			$wCm = $maxW;
		}
		return [sprintf('%.2fcm', max(1.0, $wCm)), sprintf('%.2fcm', max(0.5, $hCm))];
	}

	/**
	 * The <table:table-row> fragment for one formula: image/title row, expression row, column
	 * headers, one editable row per variable, the live-formula Result row, and (if $steps is
	 * non-empty) a trailing text block listing the substitution/reduction trace.
	 * @param string[] $steps plain-text calculation-step lines (pr() output); [] to omit
	 * @return array{rows: string, shapes: string} $shapes is a <table:shapes> fragment (possibly
	 *  empty) that the caller must place as a direct child of <table:table>, alongside the rows.
	 */
	private function odsRowsXml(FormulaEntity $f, array $data, string $imgHref, bool $hasImage, array $steps, int $imgW = 0, int $imgH = 0, float $imgYcm = 0.1): array {
		['cellMap' => $cellMap, 'scope' => $scope, 'formulaOdf' => $formulaOdf, 'cachedValue' => $cachedValue] = $data;
		$vars = $data['vars'];

		$rows = '';
		$shapes = '';
		[$frameW, $frameH] = $this->imageFrameSize($imgW, $imgH);
		if ($hasImage) {
			// An image anchored *inside* a table-cell's paragraph (the obvious approach) is
			// silently dropped by real Calc — confirmed by rendering with LibreOffice headless.
			// A table-level floating shape (<table:shapes>, the same structure Calc itself writes
			// when you paste a picture into a sheet) is what actually renders. It floats over the
			// sheet at an absolute x/y, so this reserves blank spacer rows roughly tall enough for
			// it (~0.45cm default row height) rather than needing a precise named row style.
			$spacerRows = $this->odsImageSpacerRows($imgW, $imgH);
			for ($i = 0; $i < $spacerRows; $i++) {
				$rows .= '<table:table-row><table:table-cell table:number-columns-spanned="3" office:value-type="string"><text:p/></table:table-cell>'
					. '<table:covered-table-cell/><table:covered-table-cell/></table:table-row>';
			}
			$shapes = '<table:shapes><draw:frame draw:name="FormulaImage" svg:x="0.1cm" svg:y="' . sprintf('%.3Fcm', $imgYcm) . '" svg:width="' . $frameW . '" svg:height="' . $frameH . '">'
				. '<draw:image xlink:href="' . $this->mlEsc($imgHref) . '" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
				. '</draw:frame></table:shapes>';
		} else {
			$rows .= '<table:table-row><table:table-cell table:number-columns-spanned="3" table:style-name="ceHead" office:value-type="string">'
				. '<text:p>' . $this->mlEsc($f->getName()) . '</text:p></table:table-cell>'
				. '<table:covered-table-cell/><table:covered-table-cell/></table:table-row>';
		}

		// Row 2: the raw expression text, for reference.
		$rows .= '<table:table-row>'
			. $this->odsTextCell([$this->l->t('Expression')])
			. '<table:table-cell table:number-columns-spanned="2" office:value-type="string">'
			. '<text:p>' . $this->mlEsc($f->getExpression()) . '</text:p></table:table-cell>'
			. '<table:covered-table-cell/></table:table-row>';

		// Row 3: column headers.
		$rows .= '<table:table-row>'
			. '<table:table-cell table:style-name="ceHead" office:value-type="string"><text:p>' . $this->mlEsc($this->l->t('Variable')) . '</text:p></table:table-cell>'
			. '<table:table-cell table:style-name="ceHead" office:value-type="string"><text:p>' . $this->mlEsc($this->l->t('Value')) . '</text:p></table:table-cell>'
			. '<table:table-cell table:style-name="ceHead" office:value-type="string"><text:p>' . $this->mlEsc($this->l->t('Unit')) . '</text:p></table:table-cell>'
			. '</table:table-row>';

		// One editable row per variable.
		foreach ($vars as $i => $v) {
			$key = trim((string)($v['key'] ?? ''));
			if ($key === '' || !isset($cellMap[$key])) {
				continue;
			}
			$label = trim((string)($v['label'] ?? '')) ?: $key;
			$unit = (string)($v['unit'] ?? '');
			$val = $scope[$key] ?? 0.0;
			$rows .= '<table:table-row>'
				. $this->odsTextCell([$label])
				. (is_float($val) ? $this->odsNumberCell($val) : $this->odsTextCell([$this->compiler->formatValue($val)]))
				. $this->odsTextCell([$unit])
				. '</table:table-row>';
		}

		// Result row: a real, recalculating spreadsheet formula (a list or complex result is shown as text).
		// When part of it had to be written as its value (isprime, Σ, a list input, …), a changed input
		// does not reach that part: the cell beside the unit says so, or the sheet would look live and be wrong.
		$note = empty($data['fixed']) ? '' : $this->odsTextCell([$this->l->t('This value is calculated by FormulaBase and does not recalculate in the spreadsheet.')]);
		if (!is_float($cachedValue)) {
			$rows .= '<table:table-row>'
				. $this->odsTextCell([$this->l->t('Result')])
				. $this->odsTextCell([$this->compiler->formatValue($cachedValue)])
				. $this->odsTextCell([(string)$f->getResultUnit()])
				. $note
				. '</table:table-row>';
		} else {
			$vStr = $this->odsNumFmt($cachedValue);
			$rows .= '<table:table-row>'
				. $this->odsTextCell([$this->l->t('Result')])
				. '<table:table-cell office:value-type="float" office:value="' . $this->mlEsc($vStr) . '"'
				. ' table:formula="=' . $this->mlEsc($formulaOdf) . '">'
				. '<text:p>' . $this->mlEsc($this->odsNumText($cachedValue)) . '</text:p></table:table-cell>'
				. $this->odsTextCell([(string)$f->getResultUnit()])
				. $note
				. '</table:table-row>';
		}

		// Optional: the substitution/reduction trace, as reference text (the Result cell above
		// is already the live, recalculating version of the same computation).
		if ($steps) {
			$rows .= '<table:table-row>'
				. '<table:table-cell table:number-columns-spanned="3" table:style-name="ceHead" office:value-type="string">'
				. '<text:p>' . $this->mlEsc($this->l->t('Calculation steps')) . '</text:p></table:table-cell>'
				. '<table:covered-table-cell/><table:covered-table-cell/></table:table-row>';
			foreach ($steps as $line) {
				$rows .= '<table:table-row>'
					. '<table:table-cell table:number-columns-spanned="3" office:value-type="string">'
					. '<text:p>' . $this->mlEsc((string)$line) . '</text:p></table:table-cell>'
					. '<table:covered-table-cell/><table:covered-table-cell/></table:table-row>';
			}
		}

		return ['rows' => $rows, 'shapes' => $shapes];
	}

	/**
	 * Build a single-formula .ods with a live spreadsheet formula: one row per variable
	 * (value cells B4..B(3+k), editable), a Result row whose cell is a real table:formula
	 * compiled from the expression, and the client-rendered formula image embedded above.
	 * @param array<string,mixed> $values variable key => current numeric value (from the app)
	 * @param string[] $steps plain-text calculation-step lines, or [] to omit that section
	 * @throws \RuntimeException on a malformed expression or unreadable image data
	 */
	private function buildCalcOds(FormulaEntity $f, array $values, string $imageBase64, array $steps = [], int $imgW = 0, int $imgH = 0): string {
		$hasImage = $imageBase64 !== '';
		$data = $this->odsCalcData($f, $values, $this->odsFirstVarRow($hasImage, $imgW, $imgH));
		['rows' => $rows, 'shapes' => $shapes] = $this->odsRowsXml($f, $data, 'Pictures/formula.png', $hasImage, $steps, $imgW, $imgH);

		$sheetName = str_replace("'", ' ', $this->sanitizeFilename($f->getName())) ?: 'Sheet1';

		$content = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-content'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
			. ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"'
			. ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"'
			. ' xmlns:xlink="http://www.w3.org/1999/xlink"'
			. ' xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'
			. ' office:version="1.2">'
			. '<office:automatic-styles>'
			. '<style:style style:name="ceHead" style:family="table-cell">'
			. '<style:text-properties fo:font-weight="bold"/></style:style>'
			. '</office:automatic-styles>'
			. '<office:body><office:spreadsheet>'
			. '<table:table table:name="' . $this->mlEsc($sheetName) . '">'
			. '<table:table-column table:number-columns-repeated="3"/>'
			. $shapes
			. $rows
			. '</table:table>'
			. '</office:spreadsheet></office:body></office:document-content>';

		$manifest = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
			. '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/>'
			. '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>'
			. ($hasImage ? '<manifest:file-entry manifest:full-path="Pictures/formula.png" manifest:media-type="image/png"/>' : '')
			. '</manifest:manifest>';

		$styles = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-styles'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' office:version="1.2"><office:styles/></office:document-styles>';

		$meta = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-meta'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"'
			. ' office:version="1.2"><office:meta>'
			. '<meta:generator>FormulaBase</meta:generator>'
			. '</office:meta></office:document-meta>';

		$imgBytes = '';
		if ($hasImage) {
			$raw = preg_replace('#^data:image/png;base64,#', '', $imageBase64);
			$imgBytes = base64_decode((string)$raw, true) ?: '';
			if ($imgBytes === '') {
				throw new \RuntimeException('Invalid image data');
			}
		}

		$tmp = $this->tempManager->getTemporaryFile('.ods');
		$zip = new \ZipArchive();
		$zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
		$zip->addFromString('mimetype', 'application/vnd.oasis.opendocument.spreadsheet');
		$zip->setCompressionName('mimetype', \ZipArchive::CM_STORE);
		$zip->addFromString('content.xml', $content);
		$zip->addFromString('styles.xml', $styles);
		$zip->addFromString('meta.xml', $meta);
		$zip->addFromString('META-INF/manifest.xml', $manifest);
		if ($hasImage) {
			$zip->addFromString('Pictures/formula.png', $imgBytes);
		}
		$zip->close();
		$bytes = (string)file_get_contents($tmp);
		@unlink($tmp);
		return $bytes;
	}

	/** Format a float the same way odsNumberCell does, without wrapping it in a cell. */
	private function odsNumFmt(float $value): string {
		// every digit the number has: it used to be cut to 10 decimals, which left 6 significant digits
		// of 1.2345678901e-5 in the file (and in whatever the spreadsheet then calculated from it)
		if (!is_finite($value)) {
			return '0';
		}
		return FormulaCompiler::exactNumber($value);
	}

	/** A number as text for a reader (15 significant digits, so 0.1 + 0.2 reads 0.3 and nothing real is cut off). */
	private function odsNumText(float $value): string {
		if (!is_finite($value)) {
			return $this->compiler->formatValue($value);
		}
		if ($value == 0) {
			return '0';
		}
		$s = sprintf('%.15G', $value);
		if (str_contains($s, 'E')) {
			[$m, $e] = explode('E', $s);
			return (str_contains($m, '.') ? rtrim(rtrim($m, '0'), '.') : $m) . 'E' . (int)$e;
		}
		return str_contains($s, '.') ? rtrim(rtrim($s, '0'), '.') : $s;
	}

	/**
	 * The office:text body fragment for one formula: heading, embedded formula image, the
	 * expression as text, a small variable/value/unit table, the result, and (if $steps is
	 * non-empty) the substitution/reduction trace as plain paragraphs. Read-only report style —
	 * unlike the .ods, there is no live spreadsheet formula in a text document.
	 * @param array<string,mixed> $values
	 * @param string[] $steps
	 */
	private function odtBodyXml(FormulaEntity $f, array $values, string $imgHref, bool $hasImage, array $steps, int $imgW = 0, int $imgH = 0): string {
		$vars = json_decode((string)$f->getVariables(), true);
		$vars = is_array($vars) ? array_values(array_filter($vars, 'is_array')) : [];
		$defaults = [];
		foreach ($vars as $v) {
			$key = trim((string)($v['key'] ?? ''));
			if ($key !== '') {
				$defaults[$key] = $v;
			}
		}
		$scope = [];
		foreach ($defaults as $key => $def) {
			$scope[$key] = $this->inputValue($def, $values[$key] ?? null);
		}
		$cachedValue = null;
		try {
			$cachedValue = $this->compiler->evaluate($this->compiler->parse($f->getExpression()), $scope);
			if (is_float($cachedValue) && !is_finite($cachedValue)) {
				$cachedValue = null;
			}
		} catch (\Throwable $e) {
			$cachedValue = null;
		}

		$out = '<text:h text:outline-level="1">' . $this->mlEsc($f->getName()) . '</text:h>';
		if ($hasImage) {
			[$frameW, $frameH] = $this->imageFrameSize($imgW, $imgH);
			$out .= '<text:p><draw:frame draw:name="FormulaImage" text:anchor-type="as-char" svg:width="' . $frameW . '" svg:height="' . $frameH . '">'
				. '<draw:image xlink:href="' . $this->mlEsc($imgHref) . '" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
				. '</draw:frame></text:p>';
		}
		$out .= '<text:p><text:span text:style-name="Bold">' . $this->mlEsc($this->l->t('Expression')) . ':</text:span> '
			. $this->mlEsc($f->getExpression()) . '</text:p>';

		if ($vars) {
			$out .= '<table:table table:name="Variables">'
				. '<table:table-column table:number-columns-repeated="3"/>'
				. '<table:table-row>'
				. '<table:table-cell office:value-type="string"><text:p><text:span text:style-name="Bold">' . $this->mlEsc($this->l->t('Variable')) . '</text:span></text:p></table:table-cell>'
				. '<table:table-cell office:value-type="string"><text:p><text:span text:style-name="Bold">' . $this->mlEsc($this->l->t('Value')) . '</text:span></text:p></table:table-cell>'
				. '<table:table-cell office:value-type="string"><text:p><text:span text:style-name="Bold">' . $this->mlEsc($this->l->t('Unit')) . '</text:span></text:p></table:table-cell>'
				. '</table:table-row>';
			foreach ($vars as $v) {
				$key = trim((string)($v['key'] ?? ''));
				if ($key === '') {
					continue;
				}
				$label = trim((string)($v['label'] ?? '')) ?: $key;
				$unit = (string)($v['unit'] ?? '');
				$sv = $scope[$key] ?? 0.0;
				$val = is_float($sv) ? $this->odsNumFmt($sv) : $this->compiler->formatValue($sv);
				$shown = is_float($sv) ? $this->odsNumText($sv) : $val;
				$out .= '<table:table-row>'
					. '<table:table-cell office:value-type="string"><text:p>' . $this->mlEsc($label) . '</text:p></table:table-cell>'
					. (is_float($sv)
						? '<table:table-cell office:value-type="float" office:value="' . $this->mlEsc($val) . '"><text:p>' . $this->mlEsc($shown) . '</text:p></table:table-cell>'
						: '<table:table-cell office:value-type="string"><text:p>' . $this->mlEsc($shown) . '</text:p></table:table-cell>')
					. '<table:table-cell office:value-type="string"><text:p>' . $this->mlEsc($unit) . '</text:p></table:table-cell>'
					. '</table:table-row>';
			}
			$out .= '</table:table>';
		}

		if ($cachedValue !== null) {
			$out .= '<text:p><text:span text:style-name="Bold">' . $this->mlEsc($this->l->t('Result')) . ':</text:span> '
				. $this->mlEsc(is_float($cachedValue) ? $this->odsNumText($cachedValue) : $this->compiler->formatValue($cachedValue)) . ($f->getResultUnit() ? ' ' . $this->mlEsc((string)$f->getResultUnit()) : '') . '</text:p>';
		}

		if ($steps) {
			$out .= '<text:h text:outline-level="2">' . $this->mlEsc($this->l->t('Calculation steps')) . '</text:h>';
			foreach ($steps as $line) {
				$out .= '<text:p>' . $this->mlEsc((string)$line) . '</text:p>';
			}
		}

		return $out;
	}

	/** Build a single-formula report .odt: heading, embedded formula image, expression, a
	 * variable/value/unit table, the result, and (if $steps) the calculation trace as text.
	 * @param array<string,mixed> $values
	 * @param string[] $steps
	 * @throws \RuntimeException on unreadable image data
	 */
	private function buildCalcOdt(FormulaEntity $f, array $values, string $imageBase64, array $steps = [], int $imgW = 0, int $imgH = 0): string {
		$hasImage = $imageBase64 !== '';
		$body = $this->odtBodyXml($f, $values, 'Pictures/formula.png', $hasImage, $steps, $imgW, $imgH);

		$content = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-content'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"'
			. ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"'
			. ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"'
			. ' xmlns:xlink="http://www.w3.org/1999/xlink"'
			. ' xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"'
			. ' office:version="1.2">'
			. '<office:automatic-styles>'
			. '<style:style style:name="Bold" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>'
			. '</office:automatic-styles>'
			. '<office:body><office:text>' . $body . '</office:text></office:body></office:document-content>';

		$manifest = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">'
			. '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.text"/>'
			. '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'
			. '<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>'
			. ($hasImage ? '<manifest:file-entry manifest:full-path="Pictures/formula.png" manifest:media-type="image/png"/>' : '')
			. '</manifest:manifest>';

		$styles = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-styles'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"'
			. ' office:version="1.2"><office:styles/></office:document-styles>';

		$meta = '<?xml version="1.0" encoding="UTF-8"?>'
			. '<office:document-meta'
			. ' xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"'
			. ' xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"'
			. ' office:version="1.2"><office:meta>'
			. '<meta:generator>FormulaBase</meta:generator>'
			. '</office:meta></office:document-meta>';

		$imgBytes = '';
		if ($hasImage) {
			$raw = preg_replace('#^data:image/png;base64,#', '', $imageBase64);
			$imgBytes = base64_decode((string)$raw, true) ?: '';
			if ($imgBytes === '') {
				throw new \RuntimeException('Invalid image data');
			}
		}

		$tmp = $this->tempManager->getTemporaryFile('.odt');
		$zip = new \ZipArchive();
		$zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
		$zip->addFromString('mimetype', 'application/vnd.oasis.opendocument.text');
		$zip->setCompressionName('mimetype', \ZipArchive::CM_STORE);
		$zip->addFromString('content.xml', $content);
		$zip->addFromString('styles.xml', $styles);
		$zip->addFromString('meta.xml', $meta);
		$zip->addFromString('META-INF/manifest.xml', $manifest);
		if ($hasImage) {
			$zip->addFromString('Pictures/formula.png', $imgBytes);
		}
		$zip->close();
		$bytes = (string)file_get_contents($tmp);
		@unlink($tmp);
		return $bytes;
	}

	/**
	 * Append a formula's data into an EXISTING .ods/.odt: splice a fresh fragment (built by
	 * $buildRows) into the existing content.xml just before $closeTag, keep every other zip
	 * entry byte-for-byte, and embed a uniquely-named image if provided. Best-effort — this is
	 * string surgery, not a full ODF merge — but Nextcloud Office is available to fix up any
	 * edge case it doesn't handle (multiple sheets/sections, unusual existing styles).
	 *
	 * The new parts are put in as XML nodes, not spliced in as text: the old splice wrote
	 * draw:/svg:/xlink: elements into documents that never declared those prefixes (the
	 * collection export is one), and the file it overwrote no longer opened. Anything that
	 * cannot be put in safely is refused before the file is touched.
	 *
	 * @param 'ods'|'odt' $kind
	 * @param callable(string $imgHref, array{rows:int,heightCm:float} $layout): (string|array{rows:string,shapes:string}) $buildFragment
	 *        for 'ods' it returns odsRowsXml()'s ['rows','shapes']; $layout tells where the new rows begin
	 * @throws \RuntimeException if the existing file isn't a readable ODF document or can't take the addition
	 */
	private function appendIntoOdf(string $existingBytes, string $kind, callable $buildFragment, string $imageBase64): string {
		$tmpIn = $this->tempManager->getTemporaryFile('.odf-in');
		file_put_contents($tmpIn, $existingBytes);
		$zipIn = new \ZipArchive();
		if ($zipIn->open($tmpIn) !== true) {
			@unlink($tmpIn);
			throw new \RuntimeException('The existing file is not a valid ODF document');
		}
		$content = $zipIn->getFromName('content.xml');
		$manifest = $zipIn->getFromName('META-INF/manifest.xml');
		if ($content === false || $manifest === false) {
			$zipIn->close();
			@unlink($tmpIn);
			throw new \RuntimeException('The existing file is not a valid ODF document');
		}

		$hasImage = $imageBase64 !== '';
		$imgHref = 'Pictures/formula_' . substr(md5(uniqid('', true)), 0, 10) . '.png';
		try {
			$content = $this->odfInsert((string)$content, $kind, $buildFragment, $hasImage ? $imgHref : '');
		} catch (\RuntimeException $e) {
			$zipIn->close();
			@unlink($tmpIn);
			throw $e;
		}

		$imgBytes = '';
		if ($hasImage) {
			$raw = preg_replace('#^data:image/png;base64,#', '', $imageBase64);
			$imgBytes = base64_decode((string)$raw, true) ?: '';
			if ($imgBytes === '') {
				$zipIn->close();
				@unlink($tmpIn);
				throw new \RuntimeException('Invalid image data');
			}
			$count = 0;
			$manifest = str_replace(
				'</manifest:manifest>',
				'<manifest:file-entry manifest:full-path="' . $imgHref . '" manifest:media-type="image/png"/></manifest:manifest>',
				(string)$manifest,
				$count
			);
			if ($count !== 1) {
				// a picture missing from the manifest makes the office suite call the file broken
				$zipIn->close();
				@unlink($tmpIn);
				throw new \RuntimeException('The existing file is not a valid ODF document');
			}
		}

		$tmpOut = $this->tempManager->getTemporaryFile('.odf-out');
		$zipOut = new \ZipArchive();
		$zipOut->open($tmpOut, \ZipArchive::CREATE | \ZipArchive::OVERWRITE);
		for ($i = 0; $i < $zipIn->numFiles; $i++) {
			$name = $zipIn->getNameIndex($i);
			if ($name === 'content.xml' || $name === 'META-INF/manifest.xml') {
				continue;
			}
			$data = $zipIn->getFromName($name);
			$zipOut->addFromString($name, $data === false ? '' : $data);
			if ($name === 'mimetype') {
				$zipOut->setCompressionName('mimetype', \ZipArchive::CM_STORE);
			}
		}
		$zipOut->addFromString('content.xml', $content);
		$zipOut->addFromString('META-INF/manifest.xml', $manifest);
		if ($hasImage) {
			$zipOut->addFromString($imgHref, $imgBytes);
		}
		$zipOut->close();
		$zipIn->close();
		$bytes = (string)file_get_contents($tmpOut);
		@unlink($tmpIn);
		@unlink($tmpOut);
		return $bytes;
	}

	private const ODF_NS = [
		'office' => 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
		'table' => 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
		'text' => 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
		'style' => 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
		'fo' => 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',
		'draw' => 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
		'xlink' => 'http://www.w3.org/1999/xlink',
		'svg' => 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',
	];

	/** The most rows a sheet can have (LibreOffice and Excel alike). */
	private const MAX_SHEET_ROWS = 1048576;

	/** A Calc row's height when its style does not say (0.178in). */
	private const DEFAULT_ROW_CM = 0.452;

	/**
	 * Put the fragment $buildFragment makes into content.xml: for 'odt' at the end of the
	 * text, for 'ods' below the last sheet's content (its picture into that sheet's shapes).
	 * The result is checked to read back as XML before it is used.
	 */
	private function odfInsert(string $content, string $kind, callable $buildFragment, string $imgHref): string {
		$bad = fn () => new \RuntimeException('The existing file is not a valid ODF document');
		$dom = new \DOMDocument();
		$dom->preserveWhiteSpace = true;
		if (trim($content) === '' || !@$dom->loadXML($content, LIBXML_NONET | LIBXML_PARSEHUGE)) {
			throw $bad();
		}
		$xp = new \DOMXPath($dom);
		foreach (self::ODF_NS as $p => $uri) {
			$xp->registerNamespace($p, $uri);
		}

		if ($kind === 'odt') {
			$body = $xp->query('/office:document-content/office:body/office:text');
			if (!$body || $body->length === 0) {
				throw $bad();
			}
			$target = $body->item($body->length - 1);
			$frag = $this->odfFragmentNodes($dom, (string)$buildFragment($imgHref, ['rows' => 0, 'heightCm' => 0.0]));
			foreach ($frag as $node) {
				$target->appendChild($node);
			}
		} else {
			$sheets = $xp->query('/office:document-content/office:body/office:spreadsheet/table:table');
			if (!$sheets || $sheets->length === 0) {
				throw $bad();
			}
			/** @var \DOMElement $sheet */
			$sheet = $sheets->item($sheets->length - 1);
			$layout = $this->sheetLayout($xp, $sheet);
			$built = $buildFragment($imgHref, ['rows' => $layout['rows'], 'heightCm' => $layout['heightCm']]);
			$rows = $this->odfFragmentNodes($dom, (string)($built['rows'] ?? ''));
			$newRows = 0;
			foreach ($rows as $node) {
				if ($node instanceof \DOMElement) {
					$newRows += $this->rowRepeat($node);
				}
			}
			// trailing empty rows (a sheet formatted down to its last row has them) give way
			// to the new ones; past that, a full sheet cannot take them
			$over = $layout['rows'] + $newRows + $layout['trailingRows'] - self::MAX_SHEET_ROWS;
			for ($i = count($layout['trailing']) - 1; $over > 0 && $i >= 0; $i--) {
				$tr = $layout['trailing'][$i];
				$rep = $this->rowRepeat($tr);
				if ($rep <= $over) {
					$over -= $rep;
					if ($layout['before'] === $tr) {
						$layout['before'] = $tr->nextSibling;
					}
					$tr->parentNode->removeChild($tr);
				} else {
					$tr->setAttributeNS(self::ODF_NS['table'], 'table:number-rows-repeated', (string)($rep - $over));
					$over = 0;
				}
			}
			if ($over > 0) {
				throw new \RuntimeException('The sheet has no room left below its last row');
			}
			foreach ($rows as $node) {
				$sheet->insertBefore($node, $layout['before']);
			}

			$shapes = $this->odfFragmentNodes($dom, (string)($built['shapes'] ?? ''));
			if ($shapes) {
				$existing = null;
				foreach ($sheet->childNodes as $c) {
					if ($c instanceof \DOMElement && $c->namespaceURI === self::ODF_NS['table'] && $c->localName === 'shapes') {
						$existing = $c;
						break;
					}
				}
				if ($existing !== null) {
					foreach ($shapes as $s) {
						foreach (iterator_to_array($s->childNodes) as $frame) {
							$existing->appendChild($frame);
						}
					}
				} else {
					// table:shapes comes before the columns and rows of a sheet
					$first = null;
					foreach ($sheet->childNodes as $c) {
						if ($c instanceof \DOMElement && $c->namespaceURI === self::ODF_NS['table']
							&& in_array($c->localName, ['table-column', 'table-columns', 'table-column-group', 'table-header-columns', 'table-row', 'table-rows', 'table-row-group', 'table-header-rows'], true)) {
							$first = $c;
							break;
						}
					}
					foreach ($shapes as $s) {
						$sheet->insertBefore($s, $first);
					}
				}
			}
		}

		$out = $dom->saveXML();
		// read it back strictly: to libxml an undeclared prefix is only a warning
		$prev = libxml_use_internal_errors(true);
		libxml_clear_errors();
		$check = new \DOMDocument();
		$ok = $out !== false && $check->loadXML($out, LIBXML_NONET | LIBXML_PARSEHUGE) && libxml_get_errors() === [];
		libxml_clear_errors();
		libxml_use_internal_errors($prev);
		if (!$ok) {
			throw $bad();
		}
		return $out;
	}

	/**
	 * Parse a fragment written with the usual ODF prefixes and bring its top-level nodes into
	 * $dom. The prefixes are declared on a wrapper here, so the nodes carry their namespaces
	 * and the document gets the declarations it lacks when they are inserted.
	 * @return list<\DOMNode>
	 */
	private function odfFragmentNodes(\DOMDocument $dom, string $xml): array {
		if (trim($xml) === '') {
			return [];
		}
		$decl = '';
		foreach (self::ODF_NS as $p => $uri) {
			$decl .= ' xmlns:' . $p . '="' . $uri . '"';
		}
		$frag = new \DOMDocument();
		if (!@$frag->loadXML('<w' . $decl . '>' . $xml . '</w>', LIBXML_NONET)) {
			throw new \RuntimeException('The formula could not be written into the file');
		}
		$out = [];
		foreach ($frag->documentElement->childNodes as $c) {
			$out[] = $dom->importNode($c, true);
		}
		return $out;
	}

	private function rowRepeat(\DOMElement $row): int {
		$n = (int)$row->getAttributeNS(self::ODF_NS['table'], 'number-rows-repeated');
		return $n > 0 ? $n : 1;
	}

	/** A length such as "0.452cm", "0.178in", "12pt" in centimetres; null when unreadable. */
	private function lengthCm(string $len): ?float {
		if (!preg_match('/^\s*([0-9]*\.?[0-9]+)\s*(cm|mm|in|pt|pc|px)\s*$/', $len, $m)) {
			return null;
		}
		$k = ['cm' => 1.0, 'mm' => 0.1, 'in' => 2.54, 'pt' => 2.54 / 72, 'pc' => 2.54 / 6, 'px' => 2.54 / 96][$m[2]];
		return (float)$m[1] * $k;
	}

	/**
	 * Where a sheet's content ends: how many rows (and how tall) come before the place new
	 * rows go, that place, and the empty rows trailing after it.
	 * @return array{rows:int,heightCm:float,before:?\DOMNode,trailing:list<\DOMElement>,trailingRows:int}
	 */
	private function sheetLayout(\DOMXPath $xp, \DOMElement $sheet): array {
		$heights = [];
		foreach ($xp->query('//style:style[@style:family="table-row"]') ?: [] as $st) {
			/** @var \DOMElement $st */
			$p = $xp->query('style:table-row-properties', $st)->item(0);
			$h = $p instanceof \DOMElement ? $this->lengthCm($p->getAttributeNS(self::ODF_NS['style'], 'row-height')) : null;
			if ($h !== null) {
				$heights[$st->getAttributeNS(self::ODF_NS['style'], 'name')] = $h;
			}
		}
		$tableNs = self::ODF_NS['table'];
		$isRowBox = fn ($n) => $n instanceof \DOMElement && $n->namespaceURI === $tableNs
			&& in_array($n->localName, ['table-row', 'table-rows', 'table-row-group', 'table-header-rows'], true);

		// empty rows at the very end of the sheet (directly under it)
		$trailing = [];
		$lastBox = null;
		for ($n = $sheet->lastChild; $n !== null; $n = $n->previousSibling) {
			if (!$isRowBox($n)) {
				continue;
			}
			if ($n->localName === 'table-row' && $this->rowIsEmpty($n)) {
				array_unshift($trailing, $n);
				continue;
			}
			$lastBox = $n;
			break;
		}
		if ($trailing) {
			$before = $trailing[0];
		} elseif ($lastBox !== null) {
			$before = $lastBox->nextSibling;
		} else {
			// no rows at all: before the named expressions, if any, else at the end
			$before = null;
			foreach ($sheet->childNodes as $c) {
				if ($c instanceof \DOMElement && $c->namespaceURI === $tableNs && $c->localName === 'named-expressions') {
					$before = $c;
					break;
				}
			}
		}

		$rows = 0;
		$height = 0.0;
		$trailingRows = 0;
		foreach ($sheet->getElementsByTagNameNS($tableNs, 'table-row') as $row) {
			// rows of a table inside a cell belong to that table, not the sheet
			$owner = $row->parentNode;
			while ($owner !== null && !($owner instanceof \DOMElement && $owner->namespaceURI === $tableNs && $owner->localName === 'table')) {
				$owner = $owner->parentNode;
			}
			if ($owner !== $sheet) {
				continue;
			}
			$rep = $this->rowRepeat($row);
			if (in_array($row, $trailing, true)) {
				$trailingRows += $rep;
				continue;
			}
			$rows += $rep;
			$hidden = in_array($row->getAttributeNS($tableNs, 'visibility'), ['collapse', 'filter'], true);
			$height += $hidden ? 0.0 : $rep * ($heights[$row->getAttributeNS($tableNs, 'style-name')] ?? self::DEFAULT_ROW_CM);
		}
		return ['rows' => $rows, 'heightCm' => $height, 'before' => $before, 'trailing' => $trailing, 'trailingRows' => $trailingRows];
	}

	/** A row with nothing in it: only bare cells, no value, formula, text, picture or note. */
	private function rowIsEmpty(\DOMElement $row): bool {
		$tableNs = self::ODF_NS['table'];
		foreach ($row->childNodes as $cell) {
			if (!($cell instanceof \DOMElement)) {
				continue;
			}
			if ($cell->namespaceURI !== $tableNs || !in_array($cell->localName, ['table-cell', 'covered-table-cell'], true)) {
				return false;
			}
			if ($cell->hasAttributeNS(self::ODF_NS['office'], 'value-type') || $cell->hasAttributeNS($tableNs, 'formula')
				|| $cell->hasAttributeNS($tableNs, 'number-columns-spanned') || $cell->hasAttributeNS($tableNs, 'number-rows-spanned')) {
				return false;
			}
			foreach ($cell->childNodes as $c) {
				if ($c instanceof \DOMElement || trim((string)$c->textContent) !== '') {
					return false;
				}
			}
		}
		return true;
	}

	#[NoAdminRequired]
	public function formulas(int $id): JSONResponse {
		try {
			$this->resolve($id); // any access level may read the formulas
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$out = array_map(fn ($f) => $f->jsonSerialize(), $this->formulas->findForCollection($id));
		return new JSONResponse($out);
	}

	#[NoAdminRequired]
	public function createFormula(int $id): JSONResponse {
		try {
			$this->require($id, self::PERM_EDIT);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$f = new FormulaEntity();
		$f->setCollectionId($id);
		$this->applyFormulaParams($f);
		$f->setSort($this->formulas->maxSort($id) + 1);
		$f->setCreatedAt($this->now());
		$f->setUpdatedAt($this->now());
		return new JSONResponse($this->formulas->insert($f)->jsonSerialize());
	}

	/** The formula's own editable fields, as kept in a version snapshot. */
	private function formulaSnapshot(FormulaEntity $f): array {
		return [
			'name' => $f->getName(),
			'expression' => $f->getExpression(),
			'description' => $f->getDescription(),
			'variables' => json_decode($f->getVariables() ?: '[]', true) ?: [],
			'result_unit' => $f->getResultUnit(),
			'decimals' => $f->getDecimals(),
			'notes' => $f->getNotes(),
		];
	}

	/** The user whose collection the formula is in (their settings rule its versions). */
	private function formulaOwner($f): string {
		try {
			return (string)$this->collections->findById((int)$f->getCollectionId())->getUserId();
		} catch (\Throwable $e) {
			return $this->uid();
		}
	}

	#[NoAdminRequired]
	public function updateFormula(int $id): JSONResponse {
		try {
			$f = $this->formulas->find($id);
			$this->require($f->getCollectionId(), self::PERM_EDIT);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		// The page sends the time of change its editor was opened with. When the formula has changed since,
		// the save would undo that change without a word: refuse it, and leave everything as it is.
		// A caller that does not send it saves as before.
		$base = $this->request->getParam('_baseUpdatedAt');
		$was = (string)$f->getUpdatedAt();
		$f->touch($this->now());
		if (is_string($base) && $base !== '' && ($base !== $was || !$this->formulas->claim($id, $base, $f->getUpdatedAt()))) {
			return new JSONResponse(['error' => 'The formula was changed after it was opened.'], Http::STATUS_CONFLICT);
		}
		// How many versions a formula keeps, and when they are taken, is the owner's
		// setting, not whoever is editing: an editor it was shared with, set to keep
		// one, wiped the owner's whole history with a single save (REVIEW P2).
		$owner = $this->formulaOwner($f);
		$manualVersion = in_array($this->request->getParam('_manualVersion'), ['1', 'true', true], true);
		$keep = $this->versions->keep($owner);
		if ($keep > 0 && ($manualVersion || $this->versions->when($owner) === 'auto')) {
			try {
				$this->versions->take($id, $this->formulaSnapshot($f), $keep);
			} catch (\Throwable $e) {
				// A version that cannot be taken must not cost the writer their save.
			}
		}
		$this->applyFormulaParams($f);
		return new JSONResponse($this->formulas->update($f)->jsonSerialize());
	}

	// ---- per-formula version history ----

	#[NoAdminRequired]
	public function formulaVersions(int $id): JSONResponse {
		try {
			$f = $this->formulas->find($id);
			$this->require($f->getCollectionId(), self::PERM_VIEW);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		return new JSONResponse(['versions' => $this->versions->list($id)]);
	}

	#[NoAdminRequired]
	public function readFormulaVersion(int $id, int $number): JSONResponse {
		try {
			$f = $this->formulas->find($id);
			$this->require($f->getCollectionId(), self::PERM_VIEW);
			return new JSONResponse(['data' => $this->versions->read($id, $number)]);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
	}

	#[NoAdminRequired]
	public function restoreFormulaVersion(int $id): JSONResponse {
		try {
			$f = $this->formulas->find($id);
			$this->require($f->getCollectionId(), self::PERM_EDIT);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$number = (int)($this->request->getParam('number') ?? 0);
		$uid = $this->uid();
		// Read the picked version FIRST — take() below renumbers the existing
		// versions (shifting them all up by one), so reading by number afterward
		// would land on the wrong, shifted row.
		try {
			$snap = $this->versions->read($id, $number);
		} catch (\Throwable $e) {
			return new JSONResponse(['error' => $e->getMessage()], Http::STATUS_NOT_FOUND);
		}
		// What is there now becomes #1 first (unconditionally, so a restore can
		// itself be undone), then the picked version's fields are written back.
		try {
			$this->versions->take($id, $this->formulaSnapshot($f), max(1, $this->versions->keep($this->formulaOwner($f))));
		} catch (\Throwable $e) {
			// A version that cannot be taken must not cost the writer their restore.
		}
		$f->setName((string)($snap['name'] ?? ''));
		$f->setExpression((string)($snap['expression'] ?? ''));
		$f->setDescription((string)($snap['description'] ?? ''));
		$f->setVariables(json_encode(array_values((array)($snap['variables'] ?? []))));
		$f->setResultUnit((string)($snap['result_unit'] ?? ''));
		$f->setDecimals((int)($snap['decimals'] ?? 2));
		$f->setNotes((string)($snap['notes'] ?? ''));
		$f->touch($this->now());
		return new JSONResponse($this->formulas->update($f)->jsonSerialize());
	}

	#[NoAdminRequired]
	public function deleteFormula(int $id): JSONResponse {
		try {
			$f = $this->formulas->find($id);
			$this->require($f->getCollectionId(), self::PERM_DELETE);
		} catch (ForbiddenException $e) {
			return $this->forbidden();
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		// everyone's history of it, not only the caller's: a recipient with the delete
		// level deleting a formula left the other users' rows behind (REVIEW 2026-10-04 低9)
		$this->historyMapper->deleteForFormula($f->getId());
		$this->versions->drop($f->getId());
		$this->formulas->delete($f);
		return new JSONResponse(['ok' => true]);
	}

	/** @return FormulaEntity|null the formula if it exists and the user can at least view its collection */
	private function resolvedFormula(int $id): ?FormulaEntity {
		try {
			$f = $this->formulas->find($id);
			$this->resolve($f->getCollectionId());
			return $f;
		} catch (DoesNotExistException $e) {
			return null;
		}
	}

	#[NoAdminRequired]
	public function history(int $id): JSONResponse {
		if (!$this->resolvedFormula($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$out = array_map(fn ($h) => $h->jsonSerialize(), $this->historyMapper->findForFormula($this->uid(), $id, 50));
		return new JSONResponse($out);
	}

	#[NoAdminRequired]
	public function addHistory(int $id): JSONResponse {
		$f = $this->resolvedFormula($id);
		if (!$f) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$inputs = $this->request->getParam('inputs', []);
		$h = new HistoryEntity();
		$h->setUserId($this->uid());
		$h->setFormulaId($id);
		$h->setCollectionId($f->getCollectionId());
		$h->setInputs(is_string($inputs) ? $inputs : json_encode((object)$inputs));
		$h->setLabel((string)$this->request->getParam('label', ''));
		$h->setResult(mb_substr((string)$this->request->getParam('result', ''), 0, 64));
		$h->setUnit(mb_substr((string)$this->request->getParam('unit', ''), 0, 32));
		$h->setCreatedAt($this->now());
		$saved = $this->historyMapper->insert($h);
		$this->historyMapper->trim($this->uid(), $id, 50);
		return new JSONResponse($saved->jsonSerialize());
	}

	#[NoAdminRequired]
	public function clearHistory(int $id): JSONResponse {
		// history is per-user, so clearing only affects the caller's own entries
		if (!$this->resolvedFormula($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$this->historyMapper->clearForFormula($this->uid(), $id);
		return new JSONResponse(['ok' => true]);
	}

	#[NoAdminRequired]
	public function deleteHistoryEntry(int $id): JSONResponse {
		try {
			$h = $this->historyMapper->find($id);
		} catch (DoesNotExistException $e) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		if ($h->getUserId() !== $this->uid()) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$this->historyMapper->delete($h);
		return new JSONResponse(['ok' => true]);
	}

	/* ---- internal collection sharing (permission-only, no encryption) ---- */

	/**
	 * People to share a collection with. The same search the Files sharing dialog uses
	 * (the collaborators search behind the sharee API), so the administrator's sharing
	 * settings hold here too: no listing of users when enumeration is off, only the
	 * same groups when it is restricted to them. Searching the whole account list
	 * directly let any logged-in user enumerate everyone (REVIEW 2026-10-04 中4).
	 */
	#[NoAdminRequired]
	public function searchUsers(): JSONResponse {
		$q = trim((string)$this->request->getParam('q', ''));
		$me = $this->uid();
		if (mb_strlen($q) < 1) {
			return new JSONResponse(['users' => []]);
		}
		[$result] = $this->collaboratorSearch->search($q, [IShare::TYPE_USER], false, 20, 0);
		$users = [];
		$seen = [];
		foreach (array_merge($result['exact']['users'] ?? [], $result['users'] ?? []) as $row) {
			$uid = (string)($row['value']['shareWith'] ?? '');
			if ($uid === '' || $uid === $me || isset($seen[$uid])) {
				continue;
			}
			$seen[$uid] = true;
			$users[] = ['uid' => $uid, 'name' => (string)($row['label'] ?? $uid)];
			if (count($users) >= 20) {
				break;
			}
		}
		return new JSONResponse(['users' => $users]);
	}

	/**
	 * Whether the current user may share with $recipient under Nextcloud's own rule for
	 * user shares: when "only share with group members" is on, the two must have a group
	 * in common (minus the excluded groups), as the share manager checks for file shares.
	 */
	private function mayShareWith(string $recipient): bool {
		$target = $this->userManager->get($recipient);
		$me = $this->userSession->getUser();
		if ($target === null || $me === null) {
			return false;
		}
		if ($this->config->getAppValue('core', 'shareapi_only_share_with_group_members', 'no') !== 'yes') {
			return true;
		}
		$excluded = json_decode($this->config->getAppValue('core', 'shareapi_only_share_with_group_members_exclude_group_list', '[]'), true);
		$mine = array_diff($this->groupManager->getUserGroupIds($me), is_array($excluded) ? $excluded : []);
		return array_intersect($mine, $this->groupManager->getUserGroupIds($target)) !== [];
	}

	#[NoAdminRequired]
	public function collectionShares(int $id): JSONResponse {
		if (!$this->ownedCollection($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$shares = array_map(fn (ShareEntity $s) => $s->jsonSerialize(), $this->shares->findForCollection($id));
		foreach ($shares as &$s) {
			$s['recipient_name'] = $this->displayName((string)$s['recipient_uid']);
		}
		return new JSONResponse(['shares' => $shares]);
	}

	#[NoAdminRequired]
	public function addShare(int $id): JSONResponse {
		if (!$this->ownedCollection($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$recipient = trim((string)$this->request->getParam('recipient', ''));
		$perm = (string)$this->request->getParam('perm', 'view');
		if (!isset(self::PERM_RANK[$perm])) {
			$perm = self::PERM_VIEW;
		}
		if ($recipient === '' || $this->userManager->get($recipient) === null) {
			return new JSONResponse(['error' => $this->l->t('No such user')], Http::STATUS_BAD_REQUEST);
		}
		if ($recipient === $this->uid()) {
			return new JSONResponse(['error' => $this->l->t('Cannot share with yourself')], Http::STATUS_BAD_REQUEST);
		}
		if (!$this->mayShareWith($recipient)) {
			return new JSONResponse(['error' => $this->l->t('Sharing is only allowed with members of your groups')], Http::STATUS_BAD_REQUEST);
		}
		if ($this->shares->findOne($id, $recipient) !== null) {
			return new JSONResponse(['error' => $this->l->t('Already shared with this user')], Http::STATUS_BAD_REQUEST);
		}
		$s = new ShareEntity();
		$s->setCollectionId($id);
		$s->setOwnerUid($this->uid());
		$s->setRecipientUid($recipient);
		$s->setPerm($perm);
		$s->setCreatedAt($this->now());
		$j = $this->shares->insert($s)->jsonSerialize();
		$j['recipient_name'] = $this->displayName($recipient);
		return new JSONResponse($j, Http::STATUS_CREATED);
	}

	#[NoAdminRequired]
	public function updateShare(int $id, string $uid): JSONResponse {
		if (!$this->ownedCollection($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$s = $this->shares->findOne($id, $uid);
		if ($s === null) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$perm = $this->request->getParam('perm', null);
		if ($perm !== null && isset(self::PERM_RANK[(string)$perm])) {
			$s->setPerm((string)$perm);
			$this->shares->update($s);
		}
		$j = $s->jsonSerialize();
		$j['recipient_name'] = $this->displayName($uid);
		return new JSONResponse($j);
	}

	#[NoAdminRequired]
	public function removeShare(int $id, string $uid): JSONResponse {
		if (!$this->ownedCollection($id)) {
			return new JSONResponse(['error' => 'Not found'], Http::STATUS_NOT_FOUND);
		}
		$s = $this->shares->findOne($id, $uid);
		if ($s !== null) {
			$this->shares->delete($s);
		}
		return new JSONResponse(['ok' => true]);
	}

	/* ---- full backup / restore (all collections + formulas) ---- */

	/**
	 * Download every collection and formula as a ZIP.
	 * A password is optional: when given, the archive is AES-256 encrypted with it;
	 * when empty, a plain (unencrypted) ZIP is produced. FormulaBase has no
	 * attachments and no field-level encryption, so the archive is just data.json.
	 */
	#[NoAdminRequired]
	public function backup(): JSONResponse|DataDownloadResponse {
		$uid = $this->uid();
		$password = (string)$this->request->getParam('password', '');
		$struct = $this->exportAllData($uid);

		$tmp = $this->tempManager->getTemporaryFile('.zip');
		$zip = new \ZipArchive();
		if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
			return new JSONResponse(['error' => $this->l->t('Failed to create the backup')], Http::STATUS_INTERNAL_SERVER_ERROR);
		}
		if ($password !== '') {
			$zip->setPassword($password);
		}
		$zip->addFromString('data.json', (string)json_encode($struct, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
		if ($password !== '' && !$zip->setEncryptionName('data.json', \ZipArchive::EM_AES_256)) {
			// a libzip without encryption returns false here and would have written the
			// archive in plain text under a password the user believes in (REVIEW 2026-10-04 低8)
			$zip->close();
			@unlink($tmp);
			return new JSONResponse(['error' => $this->l->t('Encrypted archives are not supported on this server')], Http::STATUS_INTERNAL_SERVER_ERROR);
		}
		$zip->close();
		$content = (string)file_get_contents($tmp);
		@unlink($tmp);

		$safeUid = preg_replace('/[^A-Za-z0-9._-]+/', '_', $uid);
		$fname = 'FormulaBase-' . $safeUid . '_' . gmdate('Ymd') . '_backup.zip';
		return new DataDownloadResponse($content, $fname, 'application/zip');
	}

	/**
	 * Restore a backup ZIP (base64 in the JSON body as `dataUrl`).
	 * `password` is only needed when the archive was created with one.
	 * `mode`: overwrite | merge | add.
	 */
	#[NoAdminRequired]
	public function restore(): JSONResponse {
		$uid = $this->uid();
		$password = (string)$this->request->getParam('password', '');
		$dataUrl = (string)$this->request->getParam('dataUrl', '');
		$mode = (string)$this->request->getParam('mode', 'overwrite');
		if (!in_array($mode, ['overwrite', 'merge', 'add'], true)) {
			$mode = 'overwrite';
		}
		$b64 = $dataUrl;
		if (($p = strpos($b64, 'base64,')) !== false) {
			$b64 = substr($b64, $p + 7);
		}
		$bin = base64_decode($b64, true);
		if ($bin === false || $bin === '') {
			return new JSONResponse(['error' => $this->l->t('The archive is invalid')], Http::STATUS_BAD_REQUEST);
		}
		if (strlen($bin) > self::MAX_BACKUP_BYTES) {
			return new JSONResponse(['error' => $this->l->t('The archive is too large')], Http::STATUS_BAD_REQUEST);
		}
		$tmp = $this->tempManager->getTemporaryFile('.zip');
		file_put_contents($tmp, $bin);
		$zip = new \ZipArchive();
		if ($zip->open($tmp) !== true) {
			@unlink($tmp);
			return new JSONResponse(['error' => $this->l->t('Cannot open the archive')], Http::STATUS_BAD_REQUEST);
		}
		// the unpacked size is in the archive's directory: look before unpacking (REVIEW 2026-10-04 中2)
		$stat = $zip->statName('data.json');
		if (is_array($stat) && (int)($stat['size'] ?? 0) > self::MAX_BACKUP_BYTES) {
			$zip->close();
			@unlink($tmp);
			return new JSONResponse(['error' => $this->l->t('The archive is too large')], Http::STATUS_BAD_REQUEST);
		}
		if ($password !== '') {
			$zip->setPassword($password);
		}
		$json = $zip->getFromName('data.json');
		if ($json === false) {
			$zip->close();
			@unlink($tmp);
			return new JSONResponse(['error' => $this->l->t('Wrong password or corrupted archive')], Http::STATUS_FORBIDDEN);
		}
		$zip->close();
		@unlink($tmp);

		$struct = json_decode($json, true);
		if (!is_array($struct) || !isset($struct['collections']) || !$this->validBackup($struct)) {
			return new JSONResponse(['error' => $this->l->t('The archive contents are invalid')], Http::STATUS_BAD_REQUEST);
		}

		// All or nothing: the import used to delete everything first and then insert row
		// by row, so a row the database refused left the user with no formulas at all
		// (REVIEW 2026-10-04 中3). Inside the transaction the new rows go in before the
		// old ones are deleted; a failure rolls the whole thing back.
		$this->db->beginTransaction();
		try {
			$result = $this->importAllData($uid, $struct, $mode);
			$this->db->commit();
		} catch (\Throwable $e) {
			$this->db->rollBack();
			return new JSONResponse(['error' => $this->l->t('The backup could not be restored; nothing was changed')], Http::STATUS_INTERNAL_SERVER_ERROR);
		}

		if ($mode === 'overwrite' && is_array($struct['settings'] ?? null)) {
			$s = $struct['settings'];
			if (array_key_exists('theme', $s) && in_array((string)$s['theme'], self::ALLOWED_THEMES, true)) {
				$this->config->setUserValue($uid, Application::APP_ID, 'theme', (string)$s['theme']);
			}
			// only a language the app ships, like the settings screen accepts (REVIEW 2026-10-04 低6)
			$lang = array_key_exists('language', $s) ? (string)$s['language'] : '';
			$lang = Application::OLD_LANGUAGES[$lang] ?? $lang;
			if ($lang === 'auto' || in_array($lang, $this->languageCodes(), true)) {
				$this->config->setUserValue($uid, Application::APP_ID, 'language', $lang);
			}
		}

		return new JSONResponse($result);
	}

	/**
	 * The shape importAllData() relies on: collections are arrays, their formulas are
	 * arrays, and the text fields are scalars (a list where a name should be would have
	 * failed half-way through the import).
	 */
	private function validBackup(array $struct): bool {
		if (!is_array($struct['collections'])) {
			return false;
		}
		foreach ($struct['collections'] as $col) {
			if (!is_array($col)) {
				return false;
			}
			foreach (['name', 'icon', 'color', 'description'] as $k) {
				if (isset($col[$k]) && !is_scalar($col[$k])) {
					return false;
				}
			}
			if (isset($col['formulas']) && !is_array($col['formulas'])) {
				return false;
			}
			foreach ($col['formulas'] ?? [] as $f) {
				if (!is_array($f)) {
					return false;
				}
				foreach (['name', 'expression', 'description', 'result_unit', 'decimals', 'notes'] as $k) {
					if (isset($f[$k]) && !is_scalar($f[$k])) {
						return false;
					}
				}
				if (isset($f['variables']) && !is_array($f['variables']) && !is_string($f['variables'])) {
					return false;
				}
			}
		}
		return true;
	}

	/** Everything needed to reconstruct the user's collections and formulas. */
	private function exportAllData(string $uid): array {
		$collections = [];
		foreach ($this->collections->findAllForUser($uid) as $c) {
			$cj = $c->jsonSerialize();
			$formulas = [];
			foreach ($this->formulas->findForCollection((int)$c->getId()) as $f) {
				$fj = $f->jsonSerialize();
				$formulas[] = [
					'name' => $fj['name'] ?? '',
					'expression' => $fj['expression'] ?? '',
					'description' => $fj['description'] ?? '',
					'variables' => $fj['variables'] ?? [],
					'result_unit' => $fj['result_unit'] ?? '',
					'decimals' => (int)($fj['decimals'] ?? 2),
					'notes' => $fj['notes'] ?? '',
				];
			}
			$collections[] = [
				'name' => $cj['name'] ?? '',
				'icon' => $cj['icon'] ?? '🧮',
				'color' => $cj['color'] ?? '#2563eb',
				'description' => $cj['description'] ?? '',
				'formulas' => $formulas,
			];
		}
		return [
			'app' => 'FormulaBase',
			'backup_version' => 1,
			'exported_at' => $this->now(),
			'collections' => $collections,
			'settings' => [
				'theme' => $this->config->getUserValue($uid, Application::APP_ID, 'theme', 'auto'),
				'language' => $this->userLanguage($uid),
			],
		];
	}

	/** Duplicate-detection signature for a formula: name + expression + variables. */
	private function formulaSignature(array $f): string {
		$vars = $f['variables'] ?? [];
		if (!is_string($vars)) {
			$vars = json_encode($vars, JSON_UNESCAPED_UNICODE);
		}
		return (string)json_encode([
			trim((string)($f['name'] ?? '')),
			trim((string)($f['expression'] ?? '')),
			$vars,
		], JSON_UNESCAPED_UNICODE);
	}

	private function insertFormulaFromArray(int $cid, array $f, int $sort): void {
		$e = new FormulaEntity();
		$e->setCollectionId($cid);
		$e->setName(mb_substr(trim((string)($f['name'] ?? '')), 0, 255));
		$e->setExpression((string)($f['expression'] ?? ''));
		$e->setDescription(mb_substr((string)($f['description'] ?? ''), 0, 5000));
		$vars = $f['variables'] ?? [];
		$e->setVariables(is_string($vars) ? $vars : json_encode(array_values((array)$vars), JSON_UNESCAPED_UNICODE));
		$e->setResultUnit(mb_substr((string)($f['result_unit'] ?? ''), 0, 32));
		$e->setDecimals(max(0, min(10, (int)($f['decimals'] ?? 2))));
		$e->setNotes((string)($f['notes'] ?? ''));
		$e->setSort($sort);
		$e->setCreatedAt($this->now());
		$e->setUpdatedAt($this->now());
		$this->formulas->insert($e);
	}

	/**
	 * Recreate collections/formulas from a backup struct.
	 * overwrite = wipe then restore; merge = add non-duplicate formulas into a
	 * same-named collection; add = always create new collections.
	 */
	private function importAllData(string $uid, array $struct, string $mode): array {
		// overwrite: the collections that exist now go only after the new ones are in
		$old = $mode === 'overwrite' ? $this->collections->findAllForUser($uid) : [];

		// merge: index existing collections by name + their formula signatures.
		$existingByName = [];
		if ($mode === 'merge') {
			foreach ($this->collections->findAllForUser($uid) as $c) {
				$cid = (int)$c->getId();
				$sigs = [];
				foreach ($this->formulas->findForCollection($cid) as $f) {
					$sigs[$this->formulaSignature($f->jsonSerialize())] = true;
				}
				$name = (string)$c->getName();
				if (!isset($existingByName[$name])) {
					$existingByName[$name] = ['id' => $cid, 'sigs' => $sigs];
				}
			}
		}

		$colCount = 0;
		$formCount = 0;
		foreach (($struct['collections'] ?? []) as $col) {
			$name = (string)($col['name'] ?? 'FormulaBase');
			$formulas = is_array($col['formulas'] ?? null) ? $col['formulas'] : [];

			if ($mode === 'merge' && isset($existingByName[$name])) {
				$cid = $existingByName[$name]['id'];
				$sort = $this->formulas->maxSort($cid);
				foreach ($formulas as $f) {
					$sig = $this->formulaSignature($f);
					if (isset($existingByName[$name]['sigs'][$sig])) {
						continue;
					}
					$existingByName[$name]['sigs'][$sig] = true;
					$this->insertFormulaFromArray($cid, $f, ++$sort);
					$formCount++;
				}
				continue;
			}

			$c = new CollectionEntity();
			$c->setUserId($uid);
			$c->setName($this->cleanName($name) === '' ? 'FormulaBase' : $this->cleanName($name));
			$c->setIcon($this->cleanIcon((string)($col['icon'] ?? self::DEFAULT_ICON)));
			$c->setColor($this->cleanColor((string)($col['color'] ?? self::DEFAULT_COLOR)));
			$c->setDescription(mb_substr((string)($col['description'] ?? ''), 0, 2000));
			$c->setSort($this->collections->maxSort($uid) + 1);
			$c->setCreatedAt($this->now());
			$c->setUpdatedAt($this->now());
			$cid = (int)$this->collections->insert($c)->getId();
			$sort = 0;
			foreach ($formulas as $f) {
				$this->insertFormulaFromArray($cid, $f, ++$sort);
				$formCount++;
			}
			$colCount++;
		}

		foreach ($old as $c) {
			$cid = (int)$c->getId();
			$this->shares->deleteForCollection($cid);
			$this->historyMapper->deleteForCollection($cid);
			$this->versions->dropMany(array_map(fn ($f) => (int)$f->getId(), $this->formulas->findForCollection($cid)));
			$this->formulas->deleteForCollection($cid);
			$this->collections->delete($c);
		}
		return ['collections' => $colCount, 'formulas' => $formCount, 'mode' => $mode];
	}

	private function applyFormulaParams(FormulaEntity $f): void {
		$name = $this->request->getParam('name', null);
		if ($name !== null) {
			$f->setName(mb_substr(trim((string)$name), 0, 255));
		}
		$expr = $this->request->getParam('expression', null);
		if ($expr !== null) {
			$f->setExpression((string)$expr);
		}
		$desc = $this->request->getParam('description', null);
		if ($desc !== null) {
			$f->setDescription(mb_substr((string)$desc, 0, 5000));
		}
		$vars = $this->request->getParam('variables', null);
		if ($vars !== null) {
			// Accept an array (from JSON body) or a pre-encoded string; store as JSON text.
			$f->setVariables(is_string($vars) ? $vars : json_encode(array_values((array)$vars)));
		}
		$unit = $this->request->getParam('result_unit', null);
		if ($unit !== null) {
			$f->setResultUnit(mb_substr((string)$unit, 0, 32));
		}
		$dec = $this->request->getParam('decimals', null);
		if ($dec !== null) {
			$f->setDecimals(max(0, min(10, (int)$dec)));
		}
		$notes = $this->request->getParam('notes', null);
		if ($notes !== null) {
			$f->setNotes((string)$notes);
		}
	}
}
