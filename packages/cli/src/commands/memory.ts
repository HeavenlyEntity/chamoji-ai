import {
	BRIEF_SECTIONS,
	MAX_BRIEF_BUDGET,
	MEMORY_REF,
	MIN_BRIEF_BUDGET,
	MemoryError,
	archiveMemory,
	assertGitRepo,
	inspectMemory,
	purgeMemory,
	readBrief,
	readMemory,
	reindexMemory,
	resolveLine,
	searchMemory,
	syncMemory,
	linesFor,
	type BriefSection,
	type CardState,
	type MemoryEntry,
	type MemoryHit,
	type SyncResult,
	type SyncStep,
} from '@chamoji/core';
import {MISSING_KEY} from '../system/env.js';
import {
	gitStep,
	NO_FACE,
	runStep,
	type Step,
	type StepOutcome,
} from '../ui/face.js';
import type {MemoryReranker} from '../ai/rerank.js';
import type {Io} from '../run.js';
import {stripControl} from '../ui/text.js';
import {
	cardLines,
	readStateFor,
	stateLines,
	unavailable,
	warnUnavailable,
	withLines,
} from '../ui/line-states.js';

/** Same code run.ts uses for a command that was used wrongly. */
const USAGE_ERROR = 2;

/**
 * What to do about an entry purged here that origin still holds. It's said
 * only after a merge, so the local ref has all that origin held when it was
 * fetched. A force-push still replaces origin's history, and the text says so.
 */
export const FORCE_STEP = `A purged entry is still on origin, so nothing was pushed. Origin's memory is merged into yours already. To remove the entry there, replace origin's memory with yours. This overwrites origin's history, and drops anything pushed there since this sync: git push --force origin ${MEMORY_REF}`;

/**
 * `chamoji memory`: `input` is what follows `memory`. Problems with memory
 * itself throw a MemoryError, which run.ts reports and exits 1 for; misuse of
 * the command exits 2. Only `sync` touches the network, and `search --ai` the
 * TypeSafe API through `reranker`, which gives undefined when there is no key;
 * the rest work on the local ref.
 */
export async function runMemory(
	input: string[],
	flags: {
		json?: boolean;
		purge?: boolean;
		ai?: boolean;
		archived?: boolean;
		because?: string;
		budget?: string;
		section?: string;
	},
	io: Io,
	reranker: () => Promise<MemoryReranker | undefined> = async () => undefined,
): Promise<number> {
	const [command = 'list', ...args] = input;
	await assertGitRepo(io.cwd);
	switch (command) {
		case 'list': {
			return list(io, flags.json ?? false, flags.archived ?? false);
		}

		case 'show': {
			return args.length === 1
				? show(io, args[0]!, flags.json ?? false)
				: usage(io, 'memory show needs one slug: chamoji memory show <slug>');
		}

		case 'search': {
			return args.length > 0
				? search(
						io,
						args.join(' '),
						{json: flags.json ?? false, ai: flags.ai ?? false},
						reranker,
					)
				: usage(
						io,
						'memory search needs a query: chamoji memory search <query> [--ai]',
					);
		}

		case 'reindex': {
			return args.length === 0
				? reindex(io)
				: usage(
						io,
						'memory reindex takes no arguments: chamoji memory reindex',
					);
		}

		case 'archive': {
			return args.length === 1
				? archive(io, args[0]!, flags.purge ?? false)
				: usage(
						io,
						'memory archive needs one slug: chamoji memory archive <slug> [--purge]',
					);
		}

		case 'sync': {
			return args.length === 0
				? sync(io, flags.json ?? false)
				: usage(io, 'memory sync takes no arguments: chamoji memory sync');
		}

		case 'resolve': {
			return args.length === 1 && flags.because !== undefined
				? resolve(io, args[0]!, flags.because, flags.json ?? false)
				: usage(
						io,
						'memory resolve needs an id and a reason: chamoji memory resolve <id> --because "<reason>"',
					);
		}

		case 'brief': {
			return args.length === 0
				? brief(io, flags)
				: usage(
						io,
						'memory brief takes no arguments: chamoji memory brief [--budget <tokens>] [--section <name>]',
					);
		}

		default: {
			return usage(
				io,
				`memory needs list, show, search, reindex, archive, sync, resolve or brief, not "${command}"`,
			);
		}
	}
}

function usage(io: Io, message: string): number {
	io.stderr(`chamoji: ${stripControl(message)}\n`);
	return USAGE_ERROR;
}

async function list(io: Io, json: boolean, archived: boolean): Promise<number> {
	const {entries, unreadable: damaged} = await inspectMemory(io.cwd, {
		archived,
	});
	let unreadable = damaged;
	if (json) {
		io.stdout(`${JSON.stringify(entries, null, 2)}\n`);
	} else if (entries.length === 0) {
		// An empty list that hides damaged entries must not read as an empty memory.
		let hidden = 0;
		if (!archived) {
			// The live list left out archived entries, readable or not.
			const all = await inspectMemory(io.cwd, {archived: true});
			hidden = all.entries.length;
			unreadable = all.unreadable;
		}

		if (hidden > 0) {
			io.stdout(
				`No live entries. ${entryCount(hidden)} archived: chamoji memory list --archived shows ${hidden === 1 ? 'it' : 'them'}.\n`,
			);
		} else if (unreadable.length === 0) {
			io.stdout(
				'Nothing in memory yet. Shipping or dropping a workstream saves it here.\n',
			);
		}
	} else {
		const slugWidth = Math.max(...entries.map(entry => entry.slug.length));
		const statuses = entries.map(entry =>
			entry.archived ? `${entry.status}, archived` : entry.status,
		);
		const statusWidth = Math.max(...statuses.map(status => status.length));
		const counts = entries.map(entry => commitCount(entry));
		const countWidth = Math.max(...counts.map(count => count.length));
		for (const [index, entry] of entries.entries()) {
			io.stdout(
				`${entry.slug.padEnd(slugWidth)}  ${(statuses[index] ?? '').padEnd(statusWidth)}  ${(counts[index] ?? '').padEnd(countWidth)}  ${label(entry)}\n`,
			);
		}
	}

	if (unreadable.length > 0) {
		io.stderr(
			`chamoji: memory has ${entryCount(unreadable.length)} that can't be read: ${unreadable.map(slug => stripControl(slug)).join(', ')}. chamoji memory show <slug> says what is wrong.\n`,
		);
	}

	return 0;
}

async function show(io: Io, slug: string, json: boolean): Promise<number> {
	const entry = await readMemory(io.cwd, slug);
	if (!entry) throw new MemoryError(`No memory for "${slug}"`);
	const read = await readStateFor(
		io.cwd,
		entry.commits.map(commit => commit.card),
	);
	const {state} = read;
	if (json) {
		const commits = entry.commits.map(commit => withLines(commit, state));
		io.stdout(
			`${JSON.stringify({...entry, commits, ...unavailable(read)}, null, 2)}\n`,
		);
		return 0;
	}

	warnUnavailable(read, io);
	const lines = [
		`${label(entry)} (${entry.slug})`,
		`${entry.archived ? 'archived, ' : ''}${entry.status}, updated ${day(entry.updatedAt)}, ${commitCount(entry)}`,
	];
	for (const {hash, subject, date, card} of entry.commits) {
		lines.push(
			'',
			`${hash.slice(0, 7)} ${stripControl(subject)}, ${day(date)}`,
			...cardLines(card, state && linesFor(state, card)).map(
				line => `  ${line}`,
			),
		);
	}

	io.stdout(`${lines.join('\n')}\n`);
	return 0;
}

async function search(
	io: Io,
	query: string,
	{json, ai}: {json: boolean; ai: boolean},
	reranker: () => Promise<MemoryReranker | undefined>,
): Promise<number> {
	const rerank = ai ? await reranker() : undefined;
	if (ai && !rerank) return usage(io, MISSING_KEY);
	let hits = await searchMemory(io.cwd, query);
	if (rerank) {
		const found = hits;
		hits = await runStep(
			io.face ?? NO_FACE,
			'Jev is ranking the matches',
			async () => rerank(query, found),
			() => ({outcome: 'ok', text: 'Jev ranked the matches'}),
		);
	}

	const read = await readStateFor(
		io.cwd,
		hits.map(hit => hit.card),
	);
	const {state} = read;
	if (json) {
		// An array has no top level to flag, so stderr says it instead.
		warnUnavailable(read, io);
		const withState = hits.map(hit => withLines(hit, state));
		io.stdout(`${JSON.stringify(withState, null, 2)}\n`);
	} else if (hits.length === 0) {
		io.stdout(`Nothing in memory matches "${stripControl(query)}".\n`);
	} else {
		warnUnavailable(read, io);
		io.stdout(hits.map(hit => hitLines(hit, state)).join(''));
	}

	return 0;
}

/** A hit and its card, safe to print: both come from commits and memory that others wrote. */
function hitLines(
	{kind, id, title, card}: MemoryHit,
	state: CardState | undefined,
): string {
	const where = kind === 'commit' ? id.slice(0, 7) : `workstream ${id}`;
	const lines = [
		`${stripControl(where)} ${stripControl(title)}`,
		...cardLines(card, state && linesFor(state, card)).map(line => `  ${line}`),
	];
	return `${lines.join('\n')}\n`;
}

async function reindex(io: Io): Promise<number> {
	const {documents} = await runStep(
		io.face ?? NO_FACE,
		'Rebuilding the search index',
		async () => reindexMemory(io.cwd),
		result => ({
			outcome: 'ok',
			text: `Indexed ${result.documents} ${result.documents === 1 ? 'document' : 'documents'}`,
		}),
	);
	io.stdout(
		`Indexed ${documents} ${documents === 1 ? 'document' : 'documents'}.\n`,
	);
	return 0;
}

async function archive(io: Io, slug: string, purge: boolean): Promise<number> {
	if (purge) {
		await purgeMemory(io.cwd, slug);
		io.stdout(
			`Purged ${slug} from local memory. If it was ever synced, origin still has it. Run chamoji memory sync: it merges origin's memory into yours first, and says what to do if origin then needs replacing.\n`,
		);
	} else {
		await archiveMemory(io.cwd, slug);
		io.stdout(
			`Archived ${slug}. It stays in memory, out of the list; chamoji memory show ${slug} still finds it.\n`,
		);
	}

	return 0;
}

/** How much of a line's text the confirmation shows. */
const RESOLVED_TEXT = 80;

/**
 * Records that a card line ended, as an empty commit on HEAD. Only a person or
 * an agent asking runs it. A ResolveError goes to run.ts, which prints it and
 * exits 1. The line's text was written by whoever made the commit, so it is
 * cleaned before it is cut.
 */
async function resolve(
	io: Io,
	id: string,
	reason: string,
	json: boolean,
): Promise<number> {
	const {hash, line} = await resolveLine(io.cwd, id, reason);
	if (json) {
		io.stdout(`${JSON.stringify({resolved: line.id, hash}, null, 2)}\n`);
		return 0;
	}

	const text = [...stripControl(line.text)].slice(0, RESOLVED_TEXT).join('');
	io.stdout(
		`Resolved ${stripControl(line.id)}: ${text}\nRecorded in ${hash.slice(0, 7)}. Push it like any commit.\n`,
	);
	return 0;
}

/**
 * The project's standing notes at HEAD, as an agent gets them. `renderBrief`
 * cleans every text in it; `--json` adds every line in every state, cleaned
 * the same way as other replies. A state git can't work out throws, and
 * run.ts reports it.
 */
async function brief(
	io: Io,
	flags: {json?: boolean; budget?: string; section?: string},
): Promise<number> {
	let budget: number | undefined;
	if (flags.budget !== undefined) {
		budget = /^\d{1,9}$/.test(flags.budget) ? Number(flags.budget) : Number.NaN;
		if (
			Number.isNaN(budget) ||
			budget < MIN_BRIEF_BUDGET ||
			budget > MAX_BRIEF_BUDGET
		) {
			return usage(
				io,
				`--budget must be a whole number from ${MIN_BRIEF_BUDGET} to ${MAX_BRIEF_BUDGET}`,
			);
		}
	}

	const {section} = flags;
	if (
		section !== undefined &&
		!(BRIEF_SECTIONS as readonly string[]).includes(section)
	) {
		return usage(io, `--section must be one of: ${BRIEF_SECTIONS.join(', ')}`);
	}

	const options = {
		...(budget === undefined ? {} : {budget}),
		...(section === undefined ? {} : {section: section as BriefSection}),
	};
	if (flags.json) {
		const {head, text, state} = await readBrief(io.cwd, options);
		io.stdout(
			`${JSON.stringify({head, text, ...stateLines(state)}, null, 2)}\n`,
		);
		return 0;
	}

	// Only `--json` prints the state, so a stored brief is all this reads.
	const {text} = await readBrief(io.cwd, {...options, textOnly: true});
	if (text !== '') io.stdout(`${text}\n`);

	return 0;
}

async function sync(io: Io, json: boolean): Promise<number> {
	const result = await gitStep(
		io.face ?? NO_FACE,
		io.cwd,
		SYNC_LABEL,
		async (env, step) => syncMemory(io.cwd, {env, onStep: relabel(step)}),
		syncOutcome,
	);
	const summary =
		syncSummary(result) ?? 'Nothing to sync: no memory here or on origin yet.';
	io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${summary}\n`);
	return 0;
}

/** The face's label while memory syncs; `relabel` names each part as it starts. */
export const SYNC_LABEL = 'Syncing memory with origin';

const SYNC_STEPS: Record<SyncStep, string> = {
	fetch: "Fetching origin's memory",
	merge: "Merging origin's memory into yours",
	push: 'Pushing memory to origin',
};

/** An `onStep` for syncMemory that relabels `step` as each part starts. */
export function relabel(step: Step | undefined): (name: SyncStep) => void {
	return name => step?.update(SYNC_STEPS[name]);
}

/** How a sync's step ends: a warning when only a force-push would finish it. */
export function syncOutcome(result: SyncResult): {
	outcome: StepOutcome;
	text: string;
} {
	if (result.needsForce) {
		return {
			outcome: 'warn',
			text: 'A purged entry is still on origin, so nothing was pushed',
		};
	}

	return {
		outcome: 'ok',
		text: syncSummary(result)?.replace(/\.$/, '') ?? 'Nothing to sync',
	};
}

/** One line on what a sync did, or undefined when there was no memory to sync. */
export function syncSummary({
	fetched,
	merged,
	pushed,
	needsForce,
	entries,
}: SyncResult): string | undefined {
	const count = entryCount(entries);
	if (needsForce) return `Merged memory here: ${count}. ${FORCE_STEP}`;
	if (pushed || merged) return `Synced memory with origin: ${count}.`;
	return fetched ? `Memory already matches origin: ${count}.` : undefined;
}

export function entryCount(entries: number): string {
	return `${entries} ${entries === 1 ? 'entry' : 'entries'}`;
}

function commitCount({commits}: MemoryEntry): string {
	return `${commits.length} ${commits.length === 1 ? 'commit' : 'commits'}`;
}

/** Memory comes from other people's clones, so none of it reaches the terminal raw. */
function label({emoji, title}: MemoryEntry): string {
	return stripControl(`${emoji ? `${emoji} ` : ''}${title}`);
}

function day(date: string): string {
	return stripControl(date).replace(/T.*$/, ''); // A year can pass four digits.
}
