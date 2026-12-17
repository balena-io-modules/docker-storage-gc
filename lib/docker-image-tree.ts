import type Docker from 'dockerode';
import type { LayerMtimes } from './docker-event-stream';

const saneRepoAttrs = function (repoAttrs: string[] | undefined) {
	if (repoAttrs == null) {
		return [];
	}
	if (
		repoAttrs.includes('<none>:<none>') ||
		repoAttrs.includes('<none>@<none>')
	) {
		return [];
	} else {
		return repoAttrs;
	}
};

export const createNode = (id: string): ImageNode => ({
	id,
	size: 0,
	sharedSize: 0,
	uniqueSize: 0,
	repoTags: [],
	repoDigests: [],
	mtime: 0,
	children: {},
});

const getMtime = function (tree: ImageNode, layerMtimes: LayerMtimes) {
	// Collect mtime candidates from all possible keys (ID, tags, digests).
	// Container events store mtime under the `from` field which may be a tag,
	// while stream init stores 0 under the sha256 ID. We need the most recent
	// value across all keys to avoid treating a recently-used image as stale.
	let max: number | undefined;
	const keys = [tree.id, ...tree.repoTags, ...tree.repoDigests];
	for (const key of keys) {
		const val = layerMtimes.get(key);
		if (val != null && (max == null || val > max)) {
			max = val;
		}
	}
	return max;
};

export interface ImageNode {
	id: string;
	size: number;
	/**
	 * Size of layers shared with other images, as reported by the engine when
	 * listImages is called with `shared-size=1`. The unique on-disk contribution
	 * of this image is `size - sharedSize`. Defaults to 0 if the engine did not
	 * report it (older engines, or the option was not requested).
	 */
	sharedSize: number;
	/** `Math.max(0, size - sharedSize)` — precomputed to avoid repeated calculation during sort. */
	uniqueSize: number;
	repoTags: string[];
	repoDigests: string[];
	/** Unix timestamp in seconds of when the image was last used */
	mtime: number;
	children: Record<string, ImageNode>;
	isUsedByAContainer?: boolean;
}

export const createTree = function (
	images: Docker.ImageInfo[],
	containers: Docker.ContainerInfo[],
	layerMtimes: LayerMtimes,
): ImageNode {
	const now = Math.floor(Date.now() / 1000); // unix seconds, matching Docker event `time` field
	const usedImageIds = new Set(containers.map((c) => c.ImageID));
	const root =
		'0000000000000000000000000000000000000000000000000000000000000000';
	// Create the root upfront so that we still return a tree when there are no images
	const tree: {
		[key: string]: ImageNode;
	} = { [root]: createNode(root) };

	const imageIds = new Set(images.map((image) => image.Id));
	for (const image of images) {
		const node = (tree[image.Id] ??= createNode(image.Id));
		// If an image's parent is not in the image list then attach it to the root,
		// otherwise it would hang off a placeholder node that is never attached to
		// the tree, making the image and all of its descendants unreachable and
		// therefore never considered for removal. This can happen with the
		// containerd image store, where the parent is only a label on the image.
		const parentId =
			image.ParentId && imageIds.has(image.ParentId) ? image.ParentId : root;
		const parent = (tree[parentId] ??= createNode(parentId));

		node.repoTags = saneRepoAttrs(image.RepoTags);
		node.repoDigests = saneRepoAttrs(image.RepoDigests);
		node.size = image.Size;
		// Engines that don't implement shared-size return -1. Treat that as 0
		// so we fall back to counting the full chain size (pre-shared-size
		// behaviour) rather than silently inflating reclaim estimates.
		node.sharedSize = image.SharedSize >= 0 ? image.SharedSize : 0;
		node.uniqueSize = Math.max(0, node.size - node.sharedSize);
		// If we haven't seen the image at all then assume it is brand new and default it's
		// mtime to `now` to avoid removing it. We record that so that the image ages
		// from when we first saw it, otherwise an image that never has an event we
		// track (or when the mtime stream isn't running) would be treated as brand
		// new on every run and never become a candidate for removal
		let mtime = getMtime(node, layerMtimes);
		if (mtime == null) {
			mtime = now;
			layerMtimes.set(image.Id, mtime);
		}
		node.mtime = mtime;
		node.isUsedByAContainer = usedImageIds.has(image.Id);
		parent.children[image.Id] = node;
	}

	tree[root].mtime = now;
	tree[root].isUsedByAContainer = false;
	return tree[root];
};

/**
 * List images with `SharedSize` populated, so we can subtract it from Size when
 * computing reclaimable space. Otherwise each shared layer counts once per
 * image that references it, inflating reclaim estimates 10-20x on builders.
 *
 * The engine fails the whole `shared-size` request if any image references a
 * layer missing from its layer store, eg `layer sha256:... was not found
 * (corruption?)`. A plain listing skips such images, so we fall back to it:
 * one corrupt image must not block GC of all others. Without shared sizes each
 * image counts at full size, as on engines without `shared-size`, so a run may
 * stop before it reclaims the requested space.
 */
const listImagesWithSharedSize = async function (
	docker: Docker,
): Promise<Docker.ImageInfo[]> {
	try {
		return await docker.listImages({
			all: true,
			// @ts-expect-error `shared-size` works but isn't in dockerode's typings yet
			'shared-size': true,
		} satisfies Docker.ListImagesOptions as Docker.ListImagesOptions);
	} catch (e: any) {
		// Only fall back on errors from the engine itself, a request that failed
		// to reach it would fail again
		if (e?.statusCode == null) {
			throw e;
		}
		console.warn(
			'Failed to list images with shared sizes, listing without them:',
			e.message ?? e,
		);
		return await docker.listImages({ all: true });
	}
};

export async function dockerImageTree(
	docker: Docker,
	layerMtimes: LayerMtimes,
) {
	const [images, containers] = await Promise.all([
		listImagesWithSharedSize(docker),
		docker.listContainers({ all: true }),
	]);
	return createTree(images, containers, layerMtimes);
}
