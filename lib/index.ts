import { EventEmitter } from 'eventemitter3';
import { DockerProgress } from 'docker-progress';
import type Docker from 'dockerode';
import type { LayerMtimes } from './docker-event-stream';
import { dockerMtimeStream } from './docker-event-stream';
import type { ImageNode } from './docker-image-tree';
import { dockerImageTree } from './docker-image-tree';
import { getDocker } from './docker';
import { setTimeout } from 'timers/promises';
import { finished } from 'node:stream';
import type { Transform } from 'node:stream';

export type RemovalType = 'tag' | 'digest' | 'id';

export interface Events {
	/**
	 * The number of images that a GC run plans to remove, emitted after the run
	 * first lists images and before it removes any. The plan assumes that every
	 * removal succeeds and frees the unique size of the image in that listing
	 * @deprecated Use `numberImagesRemoved`, which reports the images that a run removed
	 */
	numberImagesToRemove(n: number): void;
	/**
	 * The number of images that a GC run removed, emitted at the end of the run.
	 * Includes images that something else deleted while the run tried to remove them
	 */
	numberImagesRemoved(n: number): void;
	/** The duration of a GC run in milliseconds, emitted whether or not it succeeded */
	gcRunTime(duration: number): void;
	/** Emitted for every image reference that is successfully removed */
	imageRemoved(removalType: RemovalType): void;
	/** The amount of space a GC run was asked to reclaim, emitted at the start of the run */
	spaceReclaimed(reclaimSpace: number): void;
	/** The HTTP status code of a failed removal, `undefined` if the request itself failed */
	imageRemovalError(statusCode: number | undefined): void;
}
export type Metrics = EventEmitter<Events>;

interface RemovableImageNode extends ImageNode {
	removed?: true;
	children: Record<string, RemovableImageNode>;
	parent?: RemovableImageNode;
}

const isCandidateForRemoval = (node: RemovableImageNode): boolean => {
	return (
		!node.isUsedByAContainer &&
		Object.values(node.children).every((n) => n.removed)
	);
};
const getUnusedTreeLeafs = function (
	tree: RemovableImageNode,
	result: RemovableImageNode[] = [],
): RemovableImageNode[] {
	if (!tree.removed) {
		const children = Object.values(tree.children).filter((n) => !n.removed);
		if (children.length === 0 && !tree.isUsedByAContainer) {
			result.push(tree);
		} else {
			for (const child of children) {
				// We must ensure the parent is set so that we can re-check the parent
				// as a candidate for removal when its children are removed
				child.parent = tree;
				getUnusedTreeLeafs(child, result);
			}
		}
	}
	return result;
};

/** The ids of every image in the tree, excluding the root */
const getImageIds = function (
	tree: ImageNode,
	result = new Set<string>(),
): Set<string> {
	for (const child of Object.values(tree.children)) {
		result.add(child.id);
		getImageIds(child, result);
	}
	return result;
};

const sortBy = <T extends object>(key: keyof T): ((a: T, b: T) => number) => {
	return (a, b) => (a[key] > b[key] ? 1 : b[key] > a[key] ? -1 : 0);
};
const mtimeSort = sortBy('mtime');
// Sort by the reclaimable (unique) bytes of each image, not the full chain
// size. Prioritising full chain size would pop images whose removal frees
// almost nothing because all their layers are shared with other images.
const uniqueSizeSort = sortBy('uniqueSize');

const sortCandidates = (candidates: RemovableImageNode[]) => {
	candidates.sort((a, b) => {
		// mtime desc, unique-size asc — pop() removes from the end, so
		// oldest+largest-unique gets evicted first.
		return -mtimeSort(a, b) || uniqueSizeSort(a, b);
	});
};

/**
 * The images that can be removed next, ordered so that the next one to
 * remove is last. Images that were already attempted are left out, so a
 * failed removal is not retried and keeps blocking its parent. Only images in
 * `eligible` are included, so that images created during a run, eg by a
 * concurrent build, are never removed by that run
 */
const getCandidates = function (
	tree: RemovableImageNode,
	attempted: Set<string>,
	eligible: Set<string>,
): RemovableImageNode[] {
	const candidates = getUnusedTreeLeafs(tree).filter(
		// Never remove the tree root
		(node) => node !== tree && eligible.has(node.id) && !attempted.has(node.id),
	);
	sortCandidates(candidates);
	return candidates;
};

/**
 * Emits `numberImagesToRemove`, the number of images that a GC run plans to
 * remove. The plan removes the oldest, largest leafs of the first listing until
 * their unique sizes add up to `reclaimSpace`, and assumes that every removal
 * succeeds. This does not mutate the tree
 */
const emitNumberImagesToRemove = function (
	tree: RemovableImageNode,
	reclaimSpace: number,
	metrics: Metrics,
): void {
	const result = new Set<RemovableImageNode>();
	let size = 0;
	const leafs = getUnusedTreeLeafs(tree);
	sortCandidates(leafs);
	while (size < reclaimSpace) {
		const leaf = leafs.pop();
		if (leaf == null) {
			break;
		}
		if (leaf !== tree) {
			// don't count the tree root
			result.add(leaf);
			size += leaf.uniqueSize;
			const { parent } = leaf;
			if (
				parent != null &&
				!parent.isUsedByAContainer &&
				Object.values(parent.children).every((n) => result.has(n))
			) {
				// If the parent is now a candidate for deletion then add to the potential leafs and resort them
				leafs.push(parent);
				sortCandidates(leafs);
			}
		}
	}
	metrics.emit('numberImagesToRemove', result.size);
};

/**
 * Parse the output of `df -B 1 <mountpoint>` for a single filesystem
 */
export const parseDfOutput = (output: string) => {
	const [header, ...lines] = output.trim().split(/\r?\n/);
	// busybox prints `1-blocks`, GNU coreutils `1B-blocks`
	if (
		!/^Filesystem\s+1B?-blocks\s+Used\s+Available\s+Use%\s+Mounted on$/.test(
			header,
		)
	) {
		throw new Error(`Could not parse df output: ${output}`);
	}
	// Join the remaining lines, as busybox prints long filesystem names on their
	// own line, eg `/dev/mapper/...\n   <total> <used> <free> <use%> /`
	const parts = lines.join(' ').trim().split(/\s+/);
	// <filesystem> <total> <used> <free> <use%> <mountpoint>
	if (parts.length !== 6 || !/^\d+%$/.test(parts[4]) || parts[5] !== '/') {
		throw new Error(`Could not parse df output: ${output}`);
	}
	const [total, used, free] = parts.slice(1, 4).map((part) => {
		const n = Number(part);
		if (!/^\d+$/.test(part) || !Number.isSafeInteger(n)) {
			throw new Error(`Could not parse df output: ${output}`);
		}
		return n;
	});
	return { used, total, free };
};

// A multi-arch image, so that the daemon pulls the variant for its own platform
const BASE_IMAGE = 'alpine:3.23';

const recordGcRunTime = function (
	t0: ReturnType<NodeJS.HRTime>,
	metrics: Metrics,
) {
	const dt = process.hrtime(t0);
	const duration = dt[0] * 1000 + dt[1] / 1e6;
	metrics.emit('gcRunTime', duration);
};

export default class DockerGC {
	public metrics: Metrics = new EventEmitter<Events>();
	private host = 'unknown';
	private docker: Docker;
	private dockerProgress: DockerProgress;
	private currentMtimes: LayerMtimes = new Map();
	private mtimeStream: Transform | undefined;
	private mtimeStreamSetup: Promise<void> | undefined;
	private mtimeStreamController: AbortController | undefined;
	// Whether an mtime stream has been requested, so that `setDocker` can
	// restart it on the new host even if a previous `setDocker` failed
	private mtimeStreamWanted = false;

	public setHostname(hostname: string): void {
		this.host = hostname;
	}

	public async setDocker(hostObj: Docker.DockerOptions): Promise<void> {
		// An existing mtime stream would keep watching the previous docker host
		const restartMtimeStream = this.mtimeStreamWanted;
		this.destroyMtimeStream();
		this.mtimeStreamWanted = restartMtimeStream;
		this.currentMtimes = new Map();
		const docker = getDocker(hostObj);
		this.docker = docker;
		// Share the instance so that images are pulled from the same daemon that
		// we run them on, `getDocker` resolves an empty `hostObj` differently to
		// dockerode's own defaults
		this.dockerProgress = new DockerProgress({ docker });
		// Check that we can connect to the daemon
		await docker.ping();
		// The stream may have been destroyed whilst we were waiting
		if (this.mtimeStreamWanted) {
			await this.setupMtimeStream();
		}
	}

	public minDelayMs = 1000;
	public maxDelayMs = 60000;
	private async restartMtimeStream(signal: AbortSignal, attempts = 0) {
		const delayMs = Math.min(2 ** attempts * this.minDelayMs, this.maxDelayMs);
		try {
			await setTimeout(delayMs, undefined, { signal });
		} catch {
			// The mtime stream was destroyed whilst we were waiting
			return;
		}
		try {
			await this.setupMtimeStream();
		} catch ($err) {
			if (signal.aborted) {
				return;
			}
			console.error('Error restarting mtime stream:', $err);
			void this.restartMtimeStream(signal, attempts + 1);
		}
	}

	public async setupMtimeStream(): Promise<void> {
		this.mtimeStreamWanted = true;
		// Share an in progress setup so that concurrent calls don't create multiple streams
		if (this.mtimeStreamSetup == null) {
			const setup = this.startMtimeStream().finally(() => {
				// A destroy may have replaced it with a newer setup in the meantime
				if (this.mtimeStreamSetup === setup) {
					this.mtimeStreamSetup = undefined;
				}
			});
			this.mtimeStreamSetup = setup;
		}
		await this.mtimeStreamSetup;
	}

	private async startMtimeStream(): Promise<void> {
		if (this.mtimeStream != null) {
			return;
		}
		// Aborted by `destroyMtimeStream`, to cancel an in progress setup or pending restart
		this.mtimeStreamController ??= new AbortController();
		const { signal } = this.mtimeStreamController;
		const stream = await dockerMtimeStream(this.docker, this.currentMtimes);
		if (signal.aborted) {
			stream.destroy();
			return;
		}
		this.mtimeStream = stream;
		stream.on('data', (layerMtimes: LayerMtimes) => {
			this.currentMtimes = layerMtimes;
		});
		// This covers both errors and the events request ending, eg when the
		// daemon restarts, which would otherwise leave us without a stream
		finished(stream, (err) => {
			if (this.mtimeStream !== stream) {
				// The stream was intentionally destroyed
				return;
			}
			console.error('Error in mtime stream:', err ?? 'stream ended');
			this.mtimeStream = undefined;
			stream.destroy();
			void this.restartMtimeStream(signal);
		});
	}

	public destroyMtimeStream(): void {
		this.mtimeStreamWanted = false;
		this.mtimeStreamController?.abort();
		this.mtimeStreamController = undefined;
		// A setup that is still in progress has been aborted, so later setups
		// must not wait on it
		this.mtimeStreamSetup = undefined;
		const stream = this.mtimeStream;
		if (stream != null) {
			this.mtimeStream = undefined;
			// Do not remove the listeners first, the pipeline relies on them to
			// destroy the underlying events request when this stream is destroyed
			stream.destroy();
		}
	}

	/** Resolves with whether the image is gone, whether or not this call deleted it */
	private async removeImage(image: RemovableImageNode): Promise<boolean> {
		// Removing the last tag of a repository also removes the digests of that
		// repository, but references from any other repository (eg the same image
		// pulled by digest from another repo) keep the image alive, so we keep
		// removing references until the engine reports that the image was deleted
		const references: Array<[string, RemovalType]> = [
			...image.repoTags.map((tag): [string, RemovalType] => [tag, 'tag']),
			...image.repoDigests.map((digest): [string, RemovalType] => [
				digest,
				'digest',
			]),
			[image.id, 'id'],
		];
		for (const [reference, removalType] of references) {
			console.log(
				`[GC ${this.host}]: Removing image: ${reference} (id: ${image.id}, size: ${image.size}, sharedSize: ${image.sharedSize}, mtime: ${image.mtime})`,
			);
			let response: Array<Partial<Docker.ImageRemoveInfo>>;
			try {
				response = await this.docker
					.getImage(reference)
					.remove({ noprune: true });
			} catch (e: any) {
				if (e.statusCode === 404) {
					console.log(
						`[GC ${this.host}]: Image already removed: ${reference} (id: ${image.id})`,
					);
					if (removalType === 'id') {
						// Something else, eg a build's own cleanup, already deleted the image
						return true;
					}
					continue;
				}
				if (e.statusCode === 409) {
					console.log(
						`[GC ${this.host}]: Image has dependent children, skipping: ${reference} (id: ${image.id})`,
					);
					continue;
				}
				throw e;
			}
			this.metrics.emit('imageRemoved', removalType);
			if (response.some(({ Deleted }) => Deleted === image.id)) {
				return true;
			}
		}
		return false;
	}

	public async garbageCollect(
		reclaimSpace: number,
		attemptAll = false,
	): Promise<void> {
		let err: any;
		const startTime = process.hrtime();
		this.metrics.emit('spaceReclaimed', reclaimSpace);

		// Images whose removal was attempted, so that a failed removal is not retried
		const attempted = new Set<string>();
		let listed = false;
		let numberRemoved = 0;

		try {
			let tree: RemovableImageNode = await dockerImageTree(
				this.docker,
				this.currentMtimes,
			);
			listed = true;
			emitNumberImagesToRemove(tree, reclaimSpace, this.metrics);
			// Only the images of the first listing may be removed by this run
			const eligible = getImageIds(tree);
			let candidates = getCandidates(tree, attempted, eligible);

			// Removes the oldest, largest leafs first.
			// This should avoid trying to remove images with children.
			let credited = 0;
			// Whether removals were attempted since the last listing to flag that
			// sizes and candidates may be out of date. A failed removal counts too,
			// as it may have removed some references of the image before it failed
			let listingIsStale = false;
			while (credited < reclaimSpace) {
				const candidate = candidates.at(-1);
				// Credit only the layers unique to this image. The engine reports
				// `size` as the sum of every layer in the image's chain, and
				// `sharedSize` as the part of it that other images also use. The
				// removals since the listing may have left layers that were shared
				// only with the removed images unique to this one, so list again to
				// credit what removing this image frees now. Without this, layers
				// shared only among removed images would never be credited.
				// Also list again before giving up, as a parent only becomes a
				// candidate here when its children were deleted by this run
				if ((candidate == null || candidate.sharedSize > 0) && listingIsStale) {
					tree = await dockerImageTree(this.docker, this.currentMtimes);
					candidates = getCandidates(tree, attempted, eligible);
					listingIsStale = false;
					continue;
				}
				if (candidate == null) {
					break;
				}
				candidates.pop();
				attempted.add(candidate.id);
				listingIsStale = true;
				let deleted = false;
				try {
					deleted = await this.removeImage(candidate);
				} catch (e: any) {
					this.metrics.emit('imageRemovalError', e.statusCode);
					console.log(`[GC ${this.host}]: Failed to remove image: `, candidate);
					console.log(e);
					if (attemptAll) {
						err ??= e;
					} else {
						throw e;
					}
				}
				if (deleted) {
					// Only credit images that are gone, so that failed removals,
					// eg of an image that still has children, don't stop GC early
					credited += candidate.uniqueSize;
					numberRemoved++;
					candidate.removed = true;
					const { parent } = candidate;
					if (
						parent != null &&
						parent !== tree &&
						!attempted.has(parent.id) &&
						isCandidateForRemoval(parent)
					) {
						// If the parent is now a candidate for deletion then add to the potential leafs and resort them
						candidates.push(parent);
						sortCandidates(candidates);
					}
				}
			}
		} finally {
			if (listed) {
				this.metrics.emit('numberImagesRemoved', numberRemoved);
			}
			recordGcRunTime(startTime, this.metrics);
		}
		if (err != null) {
			throw err;
		}
	}

	private async getOutput(image: string, command: string[]): Promise<string> {
		const container = await this.docker.createContainer({
			Image: image,
			Cmd: command,
			Tty: true,
		});
		try {
			await container.start();
			const { StatusCode } = await container.wait();
			const logs = await container.logs({ stdout: true, follow: false });
			const output = logs.toString();
			if (StatusCode !== 0) {
				throw new Error(
					`${command.join(' ')} exited with code ${StatusCode}: ${output}`,
				);
			}
			return output;
		} finally {
			// Don't let a failure to clean up hide the result or the original error
			try {
				await container.remove({ force: true });
			} catch (e) {
				console.log(`[GC ${this.host}]: Failed to remove container:`, e);
			}
		}
	}

	private async ensureImage(image: string): Promise<void> {
		try {
			await this.docker.getImage(image).inspect();
		} catch (e: any) {
			if (e.statusCode !== 404) {
				throw e;
			}
			await this.dockerProgress.pull(image, () => {
				// noop
			});
		}
	}

	public async getDaemonFreeSpace(): Promise<{
		used: number;
		total: number;
		free: number;
	}> {
		// Only pull the image if it is missing, a pull always contacts the
		// registry, which counts towards registry rate limits and fails offline
		await this.ensureImage(BASE_IMAGE);

		const spaceStr = await this.getOutput(BASE_IMAGE, [
			'/bin/df',
			'-B',
			'1',
			'/',
		]);
		return parseDfOutput(spaceStr);
	}
}
