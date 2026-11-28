import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, expect, test} from 'vitest';
import {readSurvival} from '../../src/memory/line-survival.js';
import {
	createRepo,
	gitOutput,
	type FixtureRepo,
} from '../helpers/fixture-repo.js';

let repo: FixtureRepo | undefined;
afterEach(async () => {
	await repo?.cleanup();
	repo = undefined;
});

const rev = async (dir: string, ref: string) =>
	(await gitOutput(dir, ['rev-parse', ref])).trim();

async function cachePath(dir: string): Promise<string> {
	const gitDir = (await gitOutput(dir, ['rev-parse', '--absolute-git-dir']))
		.trim()
		.replaceAll('\\', '/');
	return path.join(gitDir, 'chamoji', 'blame-cache.json');
}

test('a commit whose lines are still there survives', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\n'}},
		{commit: 'more', files: {'a.txt': 'one\ntwo\nthree\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const result = await readSurvival(repo.dir, [first]);
	expect(result.get(first)).toEqual({survives: true, files: ['a.txt']});
});

test('a commit whose file was rewritten in full does not survive', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\n'}},
		{commit: 'rewrite', files: {'a.txt': 'red\nblue\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const second = await rev(repo.dir, 'HEAD');
	const result = await readSurvival(repo.dir, [first, second]);
	expect(result.get(first)).toEqual({survives: false, files: ['a.txt']});
	expect(result.get(second)?.survives).toBe(true);
});

test('a commit whose file was deleted does not survive', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n', 'b.txt': 'keep\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD');
	await gitOutput(repo.dir, ['rm', '-q', 'a.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'drop a']);
	const result = await readSurvival(repo.dir, [first]);
	// b.txt still holds a line of that commit, so look at a file-only commit too.
	expect(result.get(first)?.files.sort()).toEqual(['a.txt', 'b.txt']);
	expect(result.get(first)?.survives).toBe(true);

	await gitOutput(repo.dir, ['rm', '-q', 'b.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'drop b']);
	const after = await readSurvival(repo.dir, [first]);
	expect(after.get(first)).toMatchObject({survives: false});
});

test('a commit that only deleted lines has survives undefined and no files', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\n'}},
		{commit: 'trim', files: {'a.txt': 'one\n'}},
	]);
	const second = await rev(repo.dir, 'HEAD');
	const result = await readSurvival(repo.dir, [second]);
	expect(result.get(second)).toEqual({survives: undefined, files: []});
});

test('a hash git cannot show has survives undefined and no files', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const missing = 'f'.repeat(40);
	const result = await readSurvival(repo.dir, [missing]);
	expect(result.get(missing)).toEqual({survives: undefined, files: []});
});

test('a whitespace-only rewrite does not take a line away from its commit', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\n'}},
		{commit: 'indent', files: {'a.txt': '  one\n  two\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const result = await readSurvival(repo.dir, [first]);
	expect(result.get(first)?.survives).toBe(true);
});

test('a commit that only changed whitespace has survives undefined', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\n'}},
		{commit: 'indent', files: {'a.txt': '  one\n  two\n'}},
	]);
	const second = await rev(repo.dir, 'HEAD');
	const result = await readSurvival(repo.dir, [second]);
	expect(result.get(second)).toEqual({survives: undefined, files: []});
});

test('readSurvival called from a subdirectory gives the same answer as from the root', async () => {
	repo = await createRepo([
		{
			commit: 'add',
			files: {'src/a.txt': 'one\ntwo\n', 'docs/b.txt': 'three\n'},
		},
		{commit: 'rewrite docs', files: {'docs/b.txt': 'four\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const second = await rev(repo.dir, 'HEAD');
	const fromSub = await readSurvival(path.join(repo.dir, 'src'), [
		first,
		second,
	]);
	expect(fromSub.get(first)).toEqual({
		survives: true,
		files: ['docs/b.txt', 'src/a.txt'],
	});
	expect(fromSub.get(second)).toEqual({
		survives: true,
		files: ['docs/b.txt'],
	});
	// What the subdirectory's call cached is right for the root too.
	expect(await readSurvival(repo.dir, [first, second])).toEqual(fromSub);
	const cache = JSON.parse(await readFile(await cachePath(repo.dir), 'utf8'));
	expect(Object.keys(cache.files).sort()).toEqual(['docs/b.txt', 'src/a.txt']);
});

test('with head, the revision given is listed and blamed instead of HEAD', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n'}},
		{commit: 'rewrite', files: {'a.txt': 'two\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const result = await readSurvival(repo.dir, [first], {head: first});
	expect(result.get(first)?.survives).toBe(true);
	expect((await readSurvival(repo.dir, [first])).get(first)?.survives).toBe(
		false,
	);
});

test('an empty list returns an empty map and blames nothing', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const blamed: string[] = [];
	const result = await readSurvival(repo.dir, [], {
		onBlame: file => blamed.push(file),
	});
	expect(result.size).toBe(0);
	expect(blamed).toEqual([]);
});

test('an unchanged file is not blamed again', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	const first: string[] = [];
	await readSurvival(repo.dir, [hash], {onBlame: f => first.push(f)});
	expect(first).toEqual(['a.txt']);
	const blamed: string[] = [];
	const result = await readSurvival(repo.dir, [hash], {
		onBlame: f => blamed.push(f),
	});
	expect(blamed).toEqual([]);
	expect(result.get(hash)?.survives).toBe(true);
});

test('a changed file is blamed again and its old entry is dropped', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [hash]);
	await writeFile(path.join(repo.dir, 'a.txt'), 'two\n');
	await gitOutput(repo.dir, ['commit', '-q', '-a', '-m', 'change']);
	const blamed: string[] = [];
	const result = await readSurvival(repo.dir, [hash], {
		onBlame: f => blamed.push(f),
	});
	expect(blamed).toEqual(['a.txt']);
	expect(result.get(hash)?.survives).toBe(false);
	const cache = JSON.parse(await readFile(await cachePath(repo.dir), 'utf8'));
	expect(Object.keys(cache.files)).toEqual(['a.txt']);
});

test('a damaged cache file is ignored and rebuilt', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [hash]);
	const file = await cachePath(repo.dir);

	for (const damage of [
		'{not json',
		JSON.stringify({version: 99, files: {}}),
		JSON.stringify({version: 1, files: {'a.txt': {blob: 'x', owners: []}}}),
		JSON.stringify({version: 4, shallow: '', files: {'a.txt': 'nope'}}),
		JSON.stringify({
			version: 4,
			shallow: '',
			files: {'a.txt': {blob: 'x', owners: [1]}},
		}),
		JSON.stringify({
			version: 4,
			shallow: '',
			files: {'a.txt': {blob: 'x', owners: ['not a hash']}},
		}),
		'{"version":4,"shallow":"","files":{"__proto__":{"blob":"x","owners":[]}}}',
		'null',
	]) {
		await writeFile(file, damage);
		const blamed: string[] = [];
		const result = await readSurvival(repo.dir, [hash], {
			onBlame: f => blamed.push(f),
		});
		expect(blamed).toEqual(['a.txt']);
		expect(result.get(hash)?.survives).toBe(true);
		const rebuilt = JSON.parse(await readFile(file, 'utf8'));
		expect(rebuilt.version).toBe(4);
		expect(Object.getPrototypeOf(Object.prototype)).toBe(null);
	}
});

test('a cache that cannot be written still gives the answer', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	const file = await cachePath(repo.dir);
	// A file where the folder should be makes the write fail.
	await writeFile(path.dirname(file), 'in the way');
	const result = await readSurvival(repo.dir, [hash]);
	expect(result.get(hash)?.survives).toBe(true);
});

test('a path with spaces and a leading dash is blamed correctly', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'-my odd file.txt': 'one\n'}},
		{commit: 'other', files: {'b.txt': 'x\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const blamed: string[] = [];
	const result = await readSurvival(repo.dir, [first], {
		onBlame: f => blamed.push(f),
	});
	expect(result.get(first)).toEqual({
		survives: true,
		files: ['-my odd file.txt'],
	});
	expect(blamed).toEqual(['-my odd file.txt']);
});

// Windows can't create a file whose name holds a double quote.
test.skipIf(process.platform === 'win32')(
	'a path that git would quote is blamed correctly',
	async () => {
		repo = await createRepo([
			{commit: 'add', files: {'-my "odd" file.txt': 'one\n'}},
			{commit: 'other', files: {'b.txt': 'x\n'}},
		]);
		const first = await rev(repo.dir, 'HEAD~1');
		const blamed: string[] = [];
		const result = await readSurvival(repo.dir, [first], {
			onBlame: f => blamed.push(f),
		});
		expect(result.get(first)).toEqual({
			survives: true,
			files: ['-my "odd" file.txt'],
		});
		expect(blamed).toEqual(['-my "odd" file.txt']);
	},
);

test('a binary file does not count as lines added', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.bin': 'x\0y\0z\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	const result = await readSurvival(repo.dir, [hash]);
	expect(result.get(hash)).toEqual({survives: undefined, files: []});
});

test('a commit whose file was moved afterwards still survives, and files names the new path', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\nthree\nfour\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD');
	await gitOutput(repo.dir, ['mv', 'a.txt', 'b.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'move']);
	const result = await readSurvival(repo.dir, [first]);
	expect(result.get(first)).toEqual({survives: true, files: ['b.txt']});
});

test('a commit whose file was moved and then fully rewritten does not survive', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\ntwo\nthree\nfour\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD');
	await gitOutput(repo.dir, ['mv', 'a.txt', 'b.txt']);
	await writeFile(path.join(repo.dir, 'b.txt'), 'red\ngreen\nblue\ncyan\n');
	await gitOutput(repo.dir, ['add', 'b.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'move and rewrite']);
	const result = await readSurvival(repo.dir, [first]);
	expect(result.get(first)?.survives).toBe(false);
});

test('a rename git cannot trace reads as gone', async () => {
	// Too short to match by content, so git sees a delete and an add.
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const first = await rev(repo.dir, 'HEAD');
	await gitOutput(repo.dir, ['mv', 'a.txt', 'b.txt']);
	await writeFile(path.join(repo.dir, 'b.txt'), 'one\ntwo\nthree\nfour\n');
	await gitOutput(repo.dir, ['add', 'b.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'move and grow']);
	const result = await readSurvival(repo.dir, [first]);
	expect(result.get(first)).toEqual({survives: false, files: ['a.txt']});
});

test('after the commit is amended, the new hash survives although the file did not change', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const old = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [old]);
	await gitOutput(repo.dir, ['commit', '-q', '--amend', '-m', 'add, reworded']);
	const amended = await rev(repo.dir, 'HEAD');
	expect(amended).not.toBe(old);
	const blamed: string[] = [];
	const result = await readSurvival(repo.dir, [amended], {
		onBlame: f => blamed.push(f),
	});
	expect(result.get(amended)?.survives).toBe(true);
	expect(blamed).toEqual(['a.txt']);
});

test('two paths with the same content keep separate owners', async () => {
	repo = await createRepo([
		{commit: 'add a', files: {'a.txt': 'same\n'}},
		{commit: 'add b', files: {'b.txt': 'same\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const second = await rev(repo.dir, 'HEAD');
	for (let round = 0; round < 2; round++) {
		const result = await readSurvival(repo.dir, [first, second]);
		expect(result.get(first)).toEqual({survives: true, files: ['a.txt']});
		expect(result.get(second)).toEqual({survives: true, files: ['b.txt']});
	}
});

test('two calls at once both return the right answer and leave a readable cache', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n', 'b.txt': 'two\n'}},
	]);
	const hash = await rev(repo.dir, 'HEAD');
	const [x, y] = await Promise.all([
		readSurvival(repo.dir, [hash]),
		readSurvival(repo.dir, [hash]),
	]);
	expect(x.get(hash)?.survives).toBe(true);
	expect(y.get(hash)?.survives).toBe(true);
	const cache = JSON.parse(await readFile(await cachePath(repo.dir), 'utf8'));
	expect(cache.version).toBe(4);
	// Blaming stops at the first file that shows the commit survives.
	expect(Object.keys(cache.files)).toEqual(['a.txt']);
});

test('a blame cache with the old version is rebuilt', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	const blob = await rev(repo.dir, 'HEAD:a.txt');
	const file = await cachePath(repo.dir);
	// Version 2 had no shallow stamp and version 3 no added files; an entry
	// that says nobody owns a line, or that the commit added nothing, would
	// read as gone if it were used.
	await readSurvival(repo.dir, [hash]);
	for (const version of [2, 3]) {
		await writeFile(
			file,
			JSON.stringify({
				version,
				shallow: '',
				files: {'a.txt': {blob, owners: []}},
				added: {[hash]: []},
			}),
		);
		const blamed: string[] = [];
		const asked: string[] = [];
		const result = await readSurvival(repo.dir, [hash], {
			onBlame: f => blamed.push(f),
			onNumstat: h => asked.push(h),
		});
		expect(blamed).toEqual(['a.txt']);
		expect(asked).toEqual([hash]);
		expect(result.get(hash)).toEqual({survives: true, files: ['a.txt']});
		expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
			version: 4,
			shallow: '',
			files: {'a.txt': {blob, owners: [hash]}},
			added: {[hash]: ['a.txt']},
		});
	}
});

test('a second readSurvival for the same commits runs no numstat', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n'}},
		{commit: 'more', files: {'b.txt': 'two\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const second = await rev(repo.dir, 'HEAD');
	const asked: string[] = [];
	const onNumstat = (hash: string) => asked.push(hash);
	const before = await readSurvival(repo.dir, [first, second], {onNumstat});
	expect(asked.sort()).toEqual([first, second].sort());

	asked.length = 0;
	const after = await readSurvival(repo.dir, [first, second], {onNumstat});
	expect(asked).toEqual([]);
	expect(after).toEqual(before);

	// After a new commit, only the hash not seen before is asked about.
	await writeFile(path.join(repo.dir, 'c.txt'), 'three\n');
	await gitOutput(repo.dir, ['add', 'c.txt']);
	await gitOutput(repo.dir, ['commit', '-q', '-m', 'third']);
	const third = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [first, second, third], {onNumstat});
	expect(asked).toEqual([third]);
});

test('an added entry that is not an array of strings is ignored', async () => {
	repo = await createRepo([{commit: 'add', files: {'a.txt': 'one\n'}}]);
	const hash = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [hash]);
	const file = await cachePath(repo.dir);
	const saved = JSON.parse(await readFile(file, 'utf8'));
	expect(saved.added).toEqual({[hash]: ['a.txt']});

	for (const added of [
		{[hash]: 'a.txt'},
		{[hash]: [1]},
		{[hash]: null},
		{[hash]: {0: 'a.txt'}},
		{[hash]: ['a.txt', 7]},
		// A key that is not a full hash is not used, even with a good value.
		{[hash.slice(0, 7)]: ['b.txt']},
		[['a.txt']],
		'a.txt',
	]) {
		await writeFile(file, JSON.stringify({...saved, added}));
		const asked: string[] = [];
		const result = await readSurvival(repo.dir, [hash], {
			onNumstat: h => asked.push(h),
		});
		expect(asked, JSON.stringify(added)).toEqual([hash]);
		expect(result.get(hash)).toEqual({survives: true, files: ['a.txt']});
		expect(JSON.parse(await readFile(file, 'utf8')).added).toEqual({
			[hash]: ['a.txt'],
		});
	}
});

test('a commit whose added files were cached is read from the cache, whatever git would say', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n', 'b.txt': 'two\n'}},
	]);
	const hash = await rev(repo.dir, 'HEAD');
	await readSurvival(repo.dir, [hash]);
	const file = await cachePath(repo.dir);
	const saved = JSON.parse(await readFile(file, 'utf8'));
	// Only the cache could say the commit added just b.txt.
	await writeFile(file, JSON.stringify({...saved, added: {[hash]: ['b.txt']}}));
	const result = await readSurvival(repo.dir, [hash]);
	expect(result.get(hash)).toEqual({survives: true, files: ['b.txt']});
});

test('a blame cache written in a shallow clone is not used after it is deepened', async () => {
	repo = await createRepo([
		{commit: 'add', files: {'a.txt': 'one\n'}},
		{commit: 'more', files: {'a.txt': 'one\ntwo\n'}},
	]);
	const first = await rev(repo.dir, 'HEAD~1');
	const second = await rev(repo.dir, 'HEAD');
	const parent = await mkdtemp(path.join(tmpdir(), 'chamoji-shallow-'));
	try {
		const copy = path.join(parent, 'copy');
		await gitOutput(parent, [
			'clone',
			'-q',
			'--depth',
			'1',
			`file://${repo.dir}`,
			copy,
		]);
		// The shallow boundary owns every line of a.txt, the first one too.
		const shallow = await readSurvival(copy, [second]);
		expect(shallow.get(second)?.survives).toBe(true);
		const kept = JSON.parse(await readFile(await cachePath(copy), 'utf8'));
		expect(kept.shallow).toMatch(/^[0-9a-f]{64}$/);

		await gitOutput(copy, ['fetch', '-q', '--unshallow']);
		const blamed: string[] = [];
		const deep = await readSurvival(copy, [first], {
			onBlame: f => blamed.push(f),
		});
		expect(blamed).toEqual(['a.txt']);
		expect(deep.get(first)).toEqual({survives: true, files: ['a.txt']});
	} finally {
		await rm(parent, {recursive: true, force: true});
	}
});
