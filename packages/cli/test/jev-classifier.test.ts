import type {ParsedCommit} from '@chamoji/core';
import {expect, test} from 'vitest';
import {commit} from '../../core/test/helpers/commit.js';
import {
	createJevClassifier,
	jevFace,
	redact,
	type JevClient,
} from '../src/ai/jev-classifier.js';
import {recordingFace} from './helpers/recording-face.js';

type Request = Parameters<JevClient['systemOne']>[0];

/** A fake client that answers every question with `pick(commit index)`. */
function fakeClient(
	pick: (index: number) => {choice: string; confidence: number},
) {
	const requests: Request[] = [];
	const client: JevClient = {
		async systemOne(request) {
			requests.push(request);
			const answers: Record<string, {choice: string; confidence: number}> = {};
			for (const name of Object.keys(request.questions)) {
				answers[name] = pick(Number(name.slice('commit_'.length)));
			}

			return {
				answers,
				model: 'fake',
				usage: {input_tokens: 1, output_tokens: 0},
			};
		},
	};
	return {client, requests};
}

const commits = (count: number): ParsedCommit[] =>
	Array.from({length: count}, (_, index) =>
		commit(`Tidy area ${index}`, {body: 'x'.repeat(1000)}),
	);

test('sends subjects and trimmed bodies, never diffs, in batches', async () => {
	const {client, requests} = fakeClient(() => ({
		choice: 'sparkles',
		confidence: 0.9,
	}));
	const input = commits(30);
	await createJevClassifier(client, {batchSize: 25})(input);

	expect(requests).toHaveLength(2);
	const [first] = requests;
	const state = first!.state as {
		commits: Array<{subject: string; body: string}>;
	};
	expect(state.commits).toHaveLength(25);
	expect(state.commits[0]).toEqual({
		subject: 'Tidy area 0',
		body: 'x'.repeat(300),
	});
	expect(Object.keys(first!.questions)).toHaveLength(25);
	expect(Object.keys(requests[1]!.questions)).toHaveLength(5);
});

test('questions point at their commit and offer gitmojis plus none, not boom', async () => {
	const {client, requests} = fakeClient(() => ({
		choice: 'none',
		confidence: 1,
	}));
	await createJevClassifier(client)(commits(2));

	const question = requests[0]!.questions['commit_1'] as {
		type: string;
		instructions: string;
		criteria: Record<string, unknown>;
	};
	expect(question.type).toBe('choice');
	expect(question.instructions).toContain('`commits[1]`');
	expect(Object.keys(question.criteria)).toContain('sparkles');
	expect(Object.keys(question.criteria)).toContain('none');
	expect(Object.keys(question.criteria)).not.toContain('boom');
});

test('keeps only confident picks that are not none', async () => {
	const picks = [
		{choice: 'sparkles', confidence: 0.9},
		{choice: 'bug', confidence: 0.3},
		{choice: 'none', confidence: 0.95},
	];
	const {client} = fakeClient(index => picks[index]!);
	const input = commits(3);
	const result = await createJevClassifier(client)(input);

	expect([...result]).toEqual([[input[0]!.hash, 'sparkles']]);
});

test('reports how many commits it sorted', async () => {
	const {client} = fakeClient(index => ({
		choice: index === 0 ? 'bug' : 'none',
		confidence: 0.9,
	}));
	const reports: string[] = [];
	await createJevClassifier(client, {report: line => reports.push(line)})(
		commits(4),
	);
	expect(reports).toEqual(['Jev sorted 1 of 4 commits no rule could place']);
});

test('merges picks from every batch', async () => {
	const {client} = fakeClient(() => ({choice: 'bug', confidence: 0.9}));
	const input = commits(60);
	const result = await createJevClassifier(client, {batchSize: 25})(input);
	expect(result.size).toBe(60);
});

test('caps subjects and strips trailers and emails before sending', async () => {
	const {client, requests} = fakeClient(() => ({
		choice: 'none',
		confidence: 1,
	}));
	await createJevClassifier(client)([
		commit('Long first paragraph '.repeat(50), {
			body: 'Reason: talked to jane@corp.com about it.\n\nSigned-off-by: Jane Doe <jane@corp.com>\nCo-authored-by: Bob <bob@corp.com>\n',
		}),
	]);
	const sent = (
		requests[0]!.state as {commits: Array<{subject: string; body: string}>}
	).commits[0]!;
	expect(sent.subject.length).toBeLessThanOrEqual(300);
	expect(sent.body).toBe('Reason: talked to <email> about it.');
	expect(JSON.stringify(requests[0])).not.toContain('@corp.com');
	expect(Object.keys(requests[0]!.state)).toEqual(['commits']);
});

test('a failed request stops further requests and keeps earlier picks', async () => {
	let calls = 0;
	const reports: string[] = [];
	const client: JevClient = {
		async systemOne(request) {
			calls++;
			if (calls === 2) {
				throw new Error('429 rate limited');
			}

			const answers: Record<string, {choice: string; confidence: number}> = {};
			for (const name of Object.keys(request.questions)) {
				answers[name] = {choice: 'bug', confidence: 0.9};
			}

			return {answers};
		},
	};
	const result = await createJevClassifier(client, {
		batchSize: 10,
		concurrency: 1,
		report: line => reports.push(line),
	})(commits(50));

	expect(calls).toBe(2);
	expect(result.size).toBe(10);
	expect(reports).toEqual([
		'Jev request failed (429 rate limited); 40 commits left unsorted',
		'Jev sorted 10 of 50 commits no rule could place',
	]);
});

test('empty input sends nothing', async () => {
	const {client, requests} = fakeClient(() => ({choice: 'bug', confidence: 1}));
	expect((await createJevClassifier(client)([])).size).toBe(0);
	expect(requests).toHaveLength(0);
});

test('hidden and breaking gitmojis are not offered', async () => {
	const {client, requests} = fakeClient(() => ({
		choice: 'none',
		confidence: 1,
	}));
	await createJevClassifier(client)(commits(1));
	const criteria = Object.keys(
		(requests[0]!.questions['commit_0'] as {criteria: object}).criteria,
	);
	for (const code of ['boom', 'bookmark', 'twisted_rightwards_arrows']) {
		expect(criteria).not.toContain(code);
	}
});

test('rejects batch sizes that would loop forever or overflow requests', () => {
	const {client} = fakeClient(() => ({choice: 'none', confidence: 1}));
	expect(() => createJevClassifier(client, {batchSize: 0})).toThrow();
	expect(() => createJevClassifier(client, {batchSize: 31})).toThrow();
	expect(() => createJevClassifier(client, {concurrency: 0})).toThrow();
});

/** An in-memory JudgmentCache that counts saves. */
function memoryCache() {
	const judgments = new Map<
		string,
		{gitmoji: string | null; confidence: number}
	>();
	let saves = 0;
	return {
		judgments,
		saves: () => saves,
		cache: {
			get: (hash: string) => judgments.get(hash),
			set(
				hash: string,
				judgment: {gitmoji: string | null; confidence: number},
			) {
				judgments.set(hash, judgment);
			},
			async save() {
				saves++;
			},
		},
	};
}

test('a second run with the cache asks nothing and gives the same picks', async () => {
	const {client, requests} = fakeClient(index => ({
		choice: index % 2 ? 'none' : 'bug',
		confidence: 0.9,
	}));
	const memory = memoryCache();
	const input = commits(6);
	const first = await createJevClassifier(client, {cache: memory.cache})(input);
	expect(requests).toHaveLength(1);
	expect(memory.judgments.size).toBe(6);
	expect(memory.saves()).toBe(1);

	const second = await createJevClassifier(client, {cache: memory.cache})(
		input,
	);
	expect(requests).toHaveLength(1);
	expect([...second]).toEqual([...first]);
});

test('only commits missing from the cache are sent', async () => {
	const {client, requests} = fakeClient(() => ({
		choice: 'sparkles',
		confidence: 0.9,
	}));
	const memory = memoryCache();
	const input = commits(4);
	memory.cache.set(input[0]!.hash, {gitmoji: 'bug', confidence: 0.95});
	memory.cache.set(input[1]!.hash, {gitmoji: null, confidence: 0.5});
	const result = await createJevClassifier(client, {cache: memory.cache})(
		input,
	);
	expect(requests).toHaveLength(1);
	expect(Object.keys(requests[0]!.questions)).toHaveLength(2);
	expect(result.get(input[0]!.hash)).toBe('bug');
	expect(result.has(input[1]!.hash)).toBe(false);
	expect(result.get(input[2]!.hash)).toBe('sparkles');
});

test('cached picks still respect minConfidence', async () => {
	const {client} = fakeClient(() => ({choice: 'bug', confidence: 0.9}));
	const memory = memoryCache();
	const [only] = commits(1);
	memory.cache.set(only!.hash, {gitmoji: 'bug', confidence: 0.5});
	const result = await createJevClassifier(client, {
		cache: memory.cache,
		minConfidence: 0.6,
	})([only!]);
	expect(result.size).toBe(0);
});

test('a failed request caches nothing for its commits', async () => {
	const memory = memoryCache();
	const client: JevClient = {
		async systemOne() {
			throw new Error('rate limited');
		},
	};
	await createJevClassifier(client, {cache: memory.cache})(commits(3));
	expect(memory.judgments.size).toBe(0);
});

test('redact replaces a whole address, however long', () => {
	expect(redact(`from ${'a'.repeat(100)}@example.com today`)).toBe(
		'from <email> today',
	);
	expect(redact('(dev.name+tag@example.co.uk)')).toBe('(<email>)');
});

test('redact stays quick on a long run with no address in it', () => {
	const text = 'a'.repeat(200_000);
	const started = performance.now();
	expect(redact(text)).toBe(text);
	expect(performance.now() - started).toBeLessThan(1000);
});

test('jev progress counts only commits sent', async () => {
	const {client} = fakeClient(() => ({choice: 'sparkles', confidence: 0.9}));
	const memory = memoryCache();
	const input = commits(40);
	for (const cached of input.slice(0, 10)) {
		memory.cache.set(cached.hash, {gitmoji: 'bug', confidence: 0.95});
	}

	const calls: Array<[number, number]> = [];
	await createJevClassifier(client, {
		cache: memory.cache,
		batchSize: 25,
		progress: (done, total) => calls.push([done, total]),
	})(input);
	expect(calls).toEqual([
		[0, 30],
		[25, 30],
		[30, 30],
	]);
});

test('jev progress does not fire when nothing is sent', async () => {
	const {client} = fakeClient(() => ({choice: 'sparkles', confidence: 0.9}));
	const calls: Array<[number, number]> = [];
	await createJevClassifier(client, {
		progress: (done, total) => calls.push([done, total]),
	})([]);
	expect(calls).toEqual([]);
});

test('jevFace gives Jev a step of its own and counts the batches on it', async () => {
	const {client} = fakeClient(() => ({choice: 'sparkles', confidence: 0.9}));
	const {face, calls} = recordingFace();
	const jev = jevFace(face);
	const classify = jev.wrap(
		createJevClassifier(client, {batchSize: 25, progress: jev.progress}),
	);
	await classify(commits(30));
	expect(calls).toEqual([
		['step', 'Jev is sorting commits'],
		['update', 'Jev is sorting 0 of 30 commits'],
		['update', 'Jev is sorting 25 of 30 commits'],
		['update', 'Jev is sorting 30 of 30 commits'],
		['end', 'ok', 'Jev sorted 30 commits'],
	]);
});

test('jevFace ends warn when a failed request left commits unsorted', async () => {
	let requests = 0;
	const client: JevClient = {
		async systemOne(request) {
			if (++requests > 1) throw new Error('rate limited');
			const answers: Record<string, {choice: string; confidence: number}> = {};
			for (const name of Object.keys(request.questions)) {
				answers[name] = {choice: 'bug', confidence: 0.9};
			}

			return {answers};
		},
	};
	const {face, calls} = recordingFace();
	const jev = jevFace(face);
	await jev.wrap(
		createJevClassifier(client, {
			batchSize: 25,
			concurrency: 1,
			progress: jev.progress,
		}),
	)(commits(30));
	expect(calls.at(-1)).toEqual([
		'end',
		'warn',
		'Jev left 5 of 30 commits unsorted',
	]);
});

test('jevFace relabels the step a command is already running, and leaves it running', async () => {
	const {client} = fakeClient(() => ({choice: 'sparkles', confidence: 0.9}));
	const {face, calls} = recordingFace();
	const host = face.step('Planning the release');
	const jev = jevFace(face, () => host);
	await jev.wrap(
		createJevClassifier(client, {batchSize: 25, progress: jev.progress}),
	)(commits(30));
	expect(calls).toEqual([
		['step', 'Planning the release'],
		['update', 'Jev is sorting commits'],
		['update', 'Jev is sorting 0 of 30 commits'],
		['update', 'Jev is sorting 25 of 30 commits'],
		['update', 'Jev is sorting 30 of 30 commits'],
	]);
});

test('jevFace ends warn when every request fails', async () => {
	const client: JevClient = {
		async systemOne() {
			throw new Error('invalid key');
		},
	};
	const {face, calls} = recordingFace();
	const jev = jevFace(face);
	await jev.wrap(
		createJevClassifier(client, {batchSize: 25, progress: jev.progress}),
	)(commits(30));
	expect(calls).toEqual([
		['step', 'Jev is sorting commits'],
		['update', 'Jev is sorting 0 of 30 commits'],
		['end', 'warn', 'Jev left 30 of 30 commits unsorted'],
	]);
});

test('jevFace says what a hosted run left unsorted, so the host can warn', async () => {
	const client: JevClient = {
		async systemOne() {
			throw new Error('invalid key');
		},
	};
	const {face} = recordingFace();
	const host = face.step('Planning the release');
	const jev = jevFace(face, () => host);
	expect(jev.unsorted()).toBeUndefined();
	await jev.wrap(
		createJevClassifier(client, {batchSize: 25, progress: jev.progress}),
	)(commits(30));
	expect(jev.unsorted()).toBe('Jev left 30 of 30 commits unsorted');
});
