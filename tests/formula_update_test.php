<?php
/**
 * Changing a stored formula: a save that began from an older state is refused and leaves everything as it was;
 * a change the assistant asks for and that is refused does not cost a version. The database is in memory.
 */
declare(strict_types=1);
require __DIR__ . '/boot.php';

use OCA\FormulaBase\Db\FormulaEntity;
use OCA\FormulaBase\Db\FormulaMapper;
use OCA\FormulaBase\Db\FormulaVersionEntity;
use OCA\FormulaBase\Db\FormulaVersionMapper;
use OCA\FormulaBase\Service\AiTools;
use OCA\FormulaBase\Service\FormulaCompiler;
use OCA\FormulaBase\Service\FormulaVersionService;

/** The formulas table: rows by id; each find() hands out an object of its own, as a database does. */
final class Rows {
	/** @var array<int, array<string, mixed>> */
	public static array $rows = [];
	/** Run just before the next claim(): another editor's save landing between the check and the write. */
	public static ?Closure $before = null;
}
$mapper = new class() extends FormulaMapper {
	public function __construct() {
	}
	public function find(int $id): FormulaEntity {
		if (!isset(Rows::$rows[$id])) {
			throw new OCP\AppFramework\Db\DoesNotExistException('no formula');
		}
		return FormulaEntity::fromRow(Rows::$rows[$id]);
	}
	public function claim(int $id, string $base, string $now): bool {
		if (Rows::$before) {
			$f = Rows::$before;
			Rows::$before = null;
			$f();
		}
		if (Rows::$rows[$id]['updated_at'] !== $base) {
			return false;
		}
		Rows::$rows[$id]['updated_at'] = $now;
		return true;
	}
	public function update(OCP\AppFramework\Db\Entity $e): OCP\AppFramework\Db\Entity {
		foreach (['name', 'expression', 'description', 'variables', 'result_unit', 'decimals', 'notes', 'updated_at'] as $c) {
			$get = 'get' . str_replace('_', '', ucwords($c, '_'));
			Rows::$rows[$e->getId()][$c] = $e->$get();
		}
		return $e;
	}
};
$store = new class() extends FormulaVersionMapper {
	/** @var FormulaVersionEntity[] */
	public array $all = [];
	public function __construct() {
	}
	public function deleteFromNumber(int $formulaId, int $number): void {
		$this->all = array_values(array_filter($this->all, static fn ($v) => $v->getNumber() < $number));
	}
	public function findByFormulaAndNumber(int $formulaId, int $number): ?FormulaVersionEntity {
		foreach ($this->all as $v) {
			if ($v->getNumber() === $number) {
				return $v;
			}
		}
		return null;
	}
	public function update(OCP\AppFramework\Db\Entity $e): OCP\AppFramework\Db\Entity {
		return $e;
	}
	public function insert(OCP\AppFramework\Db\Entity $e): OCP\AppFramework\Db\Entity {
		$this->all[] = $e;
		return $e;
	}
	/** The expressions kept, newest first. */
	public function kept(): array {
		usort($this->all, static fn ($a, $b) => $a->getNumber() <=> $b->getNumber());
		return array_map(static fn ($v) => json_decode($v->getData(), true)['expression'], $this->all);
	}
};
$settings = ['version_keep' => '3', 'version_when' => 'auto'];
$config = stub(OCP\IConfig::class, ['getUserValue' => static function ($u, $a, $k, $d = '') use (&$settings) { return $settings[$k] ?? $d; }]);
$versions = build(FormulaVersionService::class, ['mapper' => $store, 'config' => $config]);
$cm = new class() extends OCA\FormulaBase\Db\CollectionMapper {
	public function __construct() {
	}
	public function findForUser(int $id, string $userId): OCA\FormulaBase\Db\CollectionEntity {
		return collection($id, $userId, 'Coll');
	}
	public function findById(int $id): OCA\FormulaBase\Db\CollectionEntity {
		return collection($id, 'alice', 'Coll');
	}
};
$reset = static function () use ($store): void {
	Rows::$rows = [1 => ['id' => 1, 'collection_id' => 1, 'name' => 'Area', 'expression' => 'a*b', 'description' => '', 'variables' => '[]',
		'result_unit' => '', 'decimals' => 2, 'notes' => '', 'sort' => 1, 'created_at' => '2026-01-01T00:00:00Z', 'updated_at' => '2026-01-02T03:04:05Z']];
	$store->all = [];
};
$user = stub(OCP\IUser::class, ['getUID' => static fn () => 'alice']);
$save = static function (array $params, string $method = 'updateFormula') use ($mapper, $cm, $versions, $user): array {
	$api = build(OCA\FormulaBase\Controller\ApiController::class, [
		'userSession' => stub(OCP\IUserSession::class, ['getUser' => static fn () => $user]),
		'l' => stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => (string)$s]),
		'collections' => $cm, 'formulas' => $mapper, 'versions' => $versions, 'compiler' => new FormulaCompiler(),
	]);
	(new ReflectionProperty(OCP\AppFramework\Controller::class, 'request'))->setValue($api, request($params));
	$r = $api->$method(1);
	return [$r->getStatus(), $r->getData()];
};
$form = static fn (string $expr) => ['name' => 'Area', 'expression' => $expr, 'description' => '', 'variables' => [], 'result_unit' => '', 'decimals' => 2, 'notes' => ''];

// two editors open the formula, both save
$reset();
$opened = Rows::$rows[1]['updated_at'];
[$status, $saved] = $save($form('a*b*2') + ['_baseUpdatedAt' => $opened]);
check('the first save goes through', $status === 200 && Rows::$rows[1]['expression'] === 'a*b*2', "status $status");
[$status] = $save($form('a*b*3') + ['_baseUpdatedAt' => $opened]);
check('the second is refused with 409', $status === 409, "status $status");
check('the first save is still there', Rows::$rows[1]['expression'] === 'a*b*2', Rows::$rows[1]['expression']);
check('a refused save takes no version', $store->kept() === ['a*b'], json_encode($store->kept()));
check('the time the refused editor did not see is unchanged', Rows::$rows[1]['updated_at'] === $saved['updated_at']);
[$status] = $save($form('a*b*4') + ['_baseUpdatedAt' => $saved['updated_at']]);
check('opened again, it can be saved', $status === 200 && Rows::$rows[1]['expression'] === 'a*b*4', "status $status");

// within one second of each other
$reset();
Rows::$rows[1]['updated_at'] = gmdate('Y-m-d\TH:i:s\Z', time() + 1);
$opened = Rows::$rows[1]['updated_at'];
$save($form('fast 1') + ['_baseUpdatedAt' => $opened]);
check('every change has a later time than the last', Rows::$rows[1]['updated_at'] > $opened, Rows::$rows[1]['updated_at']);
[$status] = $save($form('a*b*3') + ['_baseUpdatedAt' => $opened]);
check('two saves within a second: the second is refused', $status === 409, "status $status");

// the other save lands after the check and before the write
$reset();
$opened = Rows::$rows[1]['updated_at'];
Rows::$before = static function (): void {
	Rows::$rows[1]['expression'] = 'theirs';
	Rows::$rows[1]['updated_at'] = '2026-01-02T03:04:06Z';
};
[$status] = $save($form('mine') + ['_baseUpdatedAt' => $opened]);
check('a save in between is not written over', $status === 409 && Rows::$rows[1]['expression'] === 'theirs', "status $status, " . Rows::$rows[1]['expression']);

// an older page or another program sends no time: as before
$reset();
[$status] = $save($form('x+1'));
[$status2] = $save($form('x+2'));
check('without the time every save goes through', $status === 200 && $status2 === 200 && Rows::$rows[1]['expression'] === 'x+2');
check('and versions are taken as before', $store->kept() === ['x+1', 'a*b'], json_encode($store->kept()));

// a restored version counts as a change too
$reset();
$save($form('x+1'));
$opened = Rows::$rows[1]['updated_at'];
$save(['number' => 1], 'restoreFormulaVersion');
[$status] = $save($form('x+9') + ['_baseUpdatedAt' => $opened]);
check('a save after someone restored a version is refused', $status === 409 && Rows::$rows[1]['expression'] === 'a*b', "status $status");

// the assistant: a change that is refused must not push a version out
$reset();
foreach (['old3', 'old2', 'old1'] as $i => $x) {
	$versions->take(1, ['expression' => $x], 3);
}
$ai = build(AiTools::class, ['collections' => $cm, 'formulas' => $mapper, 'versions' => $versions, 'compiler' => new FormulaCompiler(), 'config' => $config,
	'l10nFactory' => stub(OCP\L10N\IFactory::class, ['get' => static fn () => stub(OCP\IL10N::class, ['t' => static fn ($s, $p = []) => (string)$s])])]);
$update = new ReflectionMethod(AiTools::class, 'updateFormulas');
for ($i = 0; $i < 3; $i++) {
	$r = $update->invoke($ai, 'alice', [['id' => 1, 'expression' => 'a*(b']]);
	check("AI: a formula that cannot be read is refused ($i)", $r['updated'] === 0 && count($r['failed']) === 1, json_encode($r));
}
check('AI: refused changes leave the versions alone', $store->kept() === ['old1', 'old2', 'old3'], json_encode($store->kept()));
check('AI: and the formula', Rows::$rows[1]['expression'] === 'a*b');
$opened = Rows::$rows[1]['updated_at'];
$r = $update->invoke($ai, 'alice', [['id' => 1, 'expression' => 'a+b']]);
check('AI: an accepted change is made', $r['updated'] === 1 && Rows::$rows[1]['expression'] === 'a+b', json_encode($r));
check('AI: and what was there is kept', $store->kept() === ['a*b', 'old1', 'old2'], json_encode($store->kept()));
[$status] = $save($form('mine') + ['_baseUpdatedAt' => $opened]);
check('a save after the assistant changed the formula is refused', $status === 409, "status $status");

// the statement claim() sends
$sent = [];
$expr = stub(OCP\DB\QueryBuilder\IExpressionBuilder::class, ['eq' => static fn ($a, $b, $t = null) => "$a = $b"]);
$qb = null;
$note = static function (string $what) use (&$sent, &$qb): Closure {
	return static function (...$a) use ($what, &$sent, &$qb) {
		$sent[] = $what . ' ' . implode(' ', array_map('strval', array_filter($a, static fn ($x) => $x !== null)));
		return $qb;
	};
};
$qb = stub(OCP\DB\QueryBuilder\IQueryBuilder::class, ['update' => $note('update'), 'set' => $note('set'), 'where' => $note('where'), 'andWhere' => $note('and'),
	'expr' => static fn () => $expr, 'createNamedParameter' => static fn ($v) => "<$v>", 'executeStatement' => static fn () => 0]);
if (method_exists(FormulaMapper::class, 'claim')) {
	$real = build(FormulaMapper::class, ['db' => stub(OCP\IDBConnection::class, ['getQueryBuilder' => static fn () => $qb]), 'tableName' => 'formulabase_formulas']);
	$got = $real->claim(7, 'then', 'now');
	check('claim() changes the row only in the state it was opened in', $got === false && $sent === ['update formulabase_formulas', 'set updated_at <now>', 'where id = <7>', 'and updated_at = <then>'], json_encode($sent));
}
finish();
