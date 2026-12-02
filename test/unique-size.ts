import type Docker from 'dockerode';
import { expect } from 'chai';
import DockerGC from '../build/index';
import { makeImage } from './lib/common';

interface FakeImage {
	id: string;
	size: number;
	parent?: string;
	/** Reported as `SharedSize` while the `sharesWith` image is present */
	sharedSize?: number;
	sharesWith?: string;
	/** Only listed after the first listing, like an image of a concurrent build */
	createdDuringRun?: boolean;
}

/**
 * A GC with a fake docker that holds `images`. GC removes them in the given
 * order, oldest first. Removing an image in `errors` fails with that status
 * code, and a 404 means something else already deleted it
 */
const setup = (images: FakeImage[], errors: Record<string, number> = {}) => {
	const present = new Set(
		images.filter((i) => !i.createdDuringRun).map((i) => i.id),
	);
	const attempted: string[] = [];
	const removed: string[] = [];
	let listings = 0;
	const docker = {
		listImages: () => {
			if (listings++ > 0) {
				for (const i of images.filter((image) => image.createdDuringRun)) {
					present.add(i.id);
				}
			}
			return Promise.resolve(
				images
					.filter((i) => present.has(i.id))
					.map((i) =>
						makeImage(i.id, i.parent ?? '', {
							size: i.size,
							sharedSize:
								i.sharesWith != null && present.has(i.sharesWith)
									? i.sharedSize
									: 0,
						}),
					),
			);
		},
		listContainers: () => Promise.resolve([]),
		getImage: (ref: string) => ({
			remove: () => {
				attempted.push(ref);
				const statusCode = errors[ref];
				if (statusCode === 404) {
					present.delete(ref);
				}
				if (statusCode != null) {
					return Promise.reject(
						Object.assign(new Error(`status ${statusCode}`), { statusCode }),
					);
				}
				present.delete(ref);
				removed.push(ref);
				return Promise.resolve([{ Deleted: ref }]);
			},
		}),
	};
	const gc = new DockerGC();
	Object.assign(gc, {
		docker: docker as unknown as Docker,
		currentMtimes: new Map(images.map((i, index) => [i.id, index])),
	});
	return { gc, attempted, removed };
};

// `a` and `b` share 60 bytes only with each other
const siblings: FakeImage[] = [
	{ id: 'a', size: 100, sharedSize: 60, sharesWith: 'b' },
	{ id: 'b', size: 100, sharedSize: 60, sharesWith: 'a' },
	{ id: 'c', size: 100 },
];

// All 60 bytes of `parent` are shared with `child`, which adds 40 of its own
const family: FakeImage[] = [
	{
		id: 'child',
		size: 100,
		parent: 'parent',
		sharedSize: 60,
		sharesWith: 'parent',
	},
	{ id: 'parent', size: 60, sharedSize: 60, sharesWith: 'child' },
	{ id: 'c', size: 100 },
];

describe('Unique size recalculation', function () {
	it('should credit layers that become unique after earlier removals', async function () {
		const { gc, removed } = setup(siblings);
		// `a` frees 40, then `b` frees 100. Crediting `b` with its stale 40 would remove `c` too
		await gc.garbageCollect(90);
		expect(removed).to.deep.equal(['a', 'b']);
	});

	it('should credit a parent with its full size once its children are removed', async function () {
		const { gc, removed } = setup(family);
		// `child` frees 40, then `parent` frees 60. Crediting `parent` with its stale 0 would remove `c` too
		await gc.garbageCollect(90);
		expect(removed).to.deep.equal(['child', 'parent']);
	});

	it('should credit an image that something else already removed', async function () {
		const { gc, removed } = setup(family, { child: 404 });
		// `child` is gone, so it counts and `parent` becomes a candidate
		await gc.garbageCollect(90);
		expect(removed).to.deep.equal(['parent']);
	});

	it('should not credit an image that could not be removed', async function () {
		const { gc, removed } = setup(siblings, { a: 409 });
		// Crediting `a` would stop GC after `b`, with 40 of the 50 freed
		await gc.garbageCollect(50);
		expect(removed).to.deep.equal(['b', 'c']);
	});

	it('should not retry a failed removal after listing images again', async function () {
		const { gc, attempted } = setup(siblings, { a: 500 });
		const error = await gc.garbageCollect(1000, true).catch((e: Error) => e);
		expect(error).to.have.property('message', 'status 500');
		expect(attempted).to.deep.equal(['a', 'b', 'c']);
	});

	it('should not remove images created during the run', async function () {
		const { gc, removed } = setup([
			{ id: 'new', size: 100, createdDuringRun: true },
			...siblings,
		]);
		await gc.garbageCollect(1000);
		expect(removed).to.deep.equal(['a', 'b', 'c']);
	});
});
