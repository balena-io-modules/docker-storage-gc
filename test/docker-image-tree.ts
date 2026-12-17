import type Docker from 'dockerode';
import type { ContainerInfo, ImageInfo } from 'dockerode';
import { expect } from 'chai';
import fs from 'fs';
import tk from 'timekeeper';
import { Stream } from 'node:stream';
import type { LayerMtimes } from '../build/docker-event-stream';
import { parseEventStream } from '../build/docker-event-stream';
import { createTree, dockerImageTree } from '../build/docker-image-tree';
import { createMockDocker, makeContainer, makeImage } from './lib/common';

const FROZEN_DATE = Date.UTC(2016, 0, 1);

const getLayerMtimes = async () => {
	const streamParsers = await parseEventStream(createMockDocker());

	let mtimes: LayerMtimes;
	await Stream.promises.pipeline(
		fs.createReadStream(__dirname + '/fixtures/docker-events.json'),
		...streamParsers,
		new Stream.Transform({
			objectMode: true,
			transform($data: LayerMtimes, _encoding, cb) {
				mtimes = $data;
				cb();
			},
		}),
	);
	return mtimes!;
};

describe('createTree', function () {
	it('should work with empty input', function () {
		tk.freeze(FROZEN_DATE);
		const tree = createTree([], [], new Map());
		tk.reset();
		expect(tree).to.deep.equal({
			id: '0000000000000000000000000000000000000000000000000000000000000000',
			size: 0,
			sharedSize: 0,
			uniqueSize: 0,
			repoTags: [],
			repoDigests: [],
			mtime: Math.floor(FROZEN_DATE / 1000),
			isUsedByAContainer: false,
			children: {},
		});
	});

	it('should attach images whose parent is not in the image list to the root', function () {
		const images: ImageInfo[] = [
			makeImage('sha256:child', 'sha256:missing', { tags: ['child:v1'] }),
			makeImage('sha256:grandchild', 'sha256:child', {
				tags: ['grandchild:v1'],
			}),
		];
		const tree = createTree(images, [], new Map());
		expect(tree.children).to.have.keys(['sha256:child']);
		expect(tree.children['sha256:child'].children).to.have.keys([
			'sha256:grandchild',
		]);
	});

	it('should return a tree of images', async function () {
		const images = (
			await import('./fixtures/docker-images.json', {
				with: { type: 'json' },
			})
		).default as ImageInfo[];
		const containers = (
			await import('./fixtures/docker-containers.json', {
				with: { type: 'json' },
			})
		).default as ContainerInfo[];
		const mtimes = await getLayerMtimes();
		tk.freeze(FROZEN_DATE);
		const tree = createTree(images, containers, mtimes);
		tk.reset();
		const output = {
			id: '0000000000000000000000000000000000000000000000000000000000000000',
			size: 0,
			sharedSize: 0,
			uniqueSize: 0,
			repoTags: [],
			repoDigests: [],
			mtime: 1451606400,
			isUsedByAContainer: false,
			children: {
				'sha256:6d15899cef812e2876b9d5d43d4cd863eda7b278f7b52d00975f6a9a8e817c74':
					{
						id: 'sha256:6d15899cef812e2876b9d5d43d4cd863eda7b278f7b52d00975f6a9a8e817c74',
						size: 125151141,
						sharedSize: 0,
						uniqueSize: 125151141,
						repoTags: [],
						repoDigests: [],
						mtime: 1451606400,
						isUsedByAContainer: false,
						children: {
							'sha256:e53bd4df04f86919156c4510cdc6e6c9491ec8ec226381d36aca573b46bbbbbc':
								{
									id: 'sha256:e53bd4df04f86919156c4510cdc6e6c9491ec8ec226381d36aca573b46bbbbbc',
									size: 0,
									sharedSize: 0,
									uniqueSize: 0,
									repoTags: ['project1'],
									repoDigests: [],
									mtime: 1451606400,
									isUsedByAContainer: false,
									children: {
										'sha256:6d41a4a0bf8168363e29da8a5ecbf3cd6c37e3f5a043decd5e7da6e427ba869c':
											{
												id: 'sha256:6d41a4a0bf8168363e29da8a5ecbf3cd6c37e3f5a043decd5e7da6e427ba869c',
												size: 330389,
												sharedSize: 0,
												uniqueSize: 330389,
												repoTags: ['project2'],
												repoDigests: [],
												mtime: 1448576073,
												isUsedByAContainer: false,
												children: {
													'sha256:80dc79d29cd8618e678da508fc32f7289e6f72defb534f3f287731b1f8b355ea':
														{
															id: 'sha256:80dc79d29cd8618e678da508fc32f7289e6f72defb534f3f287731b1f8b355ea',
															size: 98872,
															sharedSize: 0,
															uniqueSize: 98872,
															repoTags: [],
															repoDigests: [],
															mtime: 1451606400,
															isUsedByAContainer: false,
															children: {},
														},
												},
											},
									},
								},
						},
					},
				'sha256:902b87aaaec929e80541486828959f14fa061f529ad7f37ab300d4ef9f3a0dbf':
					{
						id: 'sha256:902b87aaaec929e80541486828959f14fa061f529ad7f37ab300d4ef9f3a0dbf',
						size: 125151141,
						sharedSize: 0,
						uniqueSize: 125151141,
						repoTags: [],
						repoDigests: [],
						mtime: 1451606400,
						isUsedByAContainer: false,
						children: {
							'sha256:9a61b6b1315e6b457c31a03346ab94486a2f5397f4a82219bee01eead1c34c2e':
								{
									id: 'sha256:9a61b6b1315e6b457c31a03346ab94486a2f5397f4a82219bee01eead1c34c2e',
									size: 0,
									sharedSize: 0,
									uniqueSize: 0,
									repoTags: ['resin/project3'],
									repoDigests: [],
									mtime: 1448576073,
									isUsedByAContainer: false,
									children: {},
								},
						},
					},
				'sha256:5b0d59026729b68570d99bc4f3f7c31a2e4f2a5736435641565d93e7c25bd2c3':
					{
						id: 'sha256:5b0d59026729b68570d99bc4f3f7c31a2e4f2a5736435641565d93e7c25bd2c3',
						size: 125151141,
						sharedSize: 0,
						uniqueSize: 125151141,
						repoTags: ['busybox:latest'],
						repoDigests: [
							'sha256:a8cf7ff6367c2afa2a90acd081b484cbded349a7076e7bdf37a05279f276bc12',
						],
						mtime: 1448576072,
						isUsedByAContainer: true,
						children: {},
					},
			},
		};
		expect(tree).to.deep.equal(output);
	});

	describe('mtime resolution', function () {
		it('should resolve mtime from repoTags when ID key is 0', function () {
			const recentTime = 1700000000;
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', { tags: ['myapp:latest'] }),
			];
			const mtimes: LayerMtimes = new Map([
				['sha256:img1', 0], // set by parseEventStream init
				['myapp:latest', recentTime], // set by container event with from=tag
			]);

			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			// Should resolve to the tag-keyed mtime, not the ID-keyed 0
			expect(tree.children['sha256:img1'].mtime).to.equal(recentTime);
		});

		it('should resolve mtime recorded by a container event that used an untagged reference', async function () {
			const recentTime = 1700000000;
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', { tags: ['alpine:latest'] }),
			];
			const [parser, transform] = await parseEventStream({
				listImages: () => Promise.resolve(images),
			} as unknown as Docker);
			let mtimes: LayerMtimes = new Map();
			await Stream.promises.pipeline(
				Stream.Readable.from([
					JSON.stringify({
						status: 'start',
						id: 'c1',
						from: 'alpine',
						time: recentTime,
					}),
				]),
				parser,
				transform,
				new Stream.Writable({
					objectMode: true,
					write(data: LayerMtimes, _encoding, cb) {
						mtimes = data;
						cb();
					},
				}),
			);

			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			expect(tree.children['sha256:img1'].mtime).to.equal(recentTime);
		});

		it('should resolve mtime from repoDigests when ID key is 0', function () {
			const recentTime = 1700000000;
			const digest =
				'sha256:a8cf7ff6367c2afa2a90acd081b484cbded349a7076e7bdf37a05279f276bc12';
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', { digests: [digest] }),
			];
			const mtimes: LayerMtimes = new Map([
				['sha256:img1', 0],
				[digest, recentTime],
			]);

			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			expect(tree.children['sha256:img1'].mtime).to.equal(recentTime);
		});

		it('should prefer most recent mtime when ID and tag are both non-zero', function () {
			const idTime = 1700000000;
			const tagTime = 1600000000;
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', { tags: ['myapp:latest'] }),
			];
			const mtimes: LayerMtimes = new Map([
				['sha256:img1', idTime],
				['myapp:latest', tagTime],
			]);

			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			expect(tree.children['sha256:img1'].mtime).to.equal(idTime);
		});

		it('should default to now for images not in layerMtimes', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:new-image', '', { tags: ['justbuilt:v1'] }),
			];
			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], new Map());
			tk.reset();

			const expectedNow = Math.floor(FROZEN_DATE / 1000);
			expect(tree.children['sha256:new-image'].mtime).to.equal(expectedNow);
		});

		it('should keep the mtime of when an image was first seen', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:built', '', { tags: ['built:v1'] }),
			];
			const mtimes: LayerMtimes = new Map();

			tk.freeze(FROZEN_DATE);
			createTree(images, [], mtimes);
			tk.freeze(FROZEN_DATE + 3600 * 1000);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			expect(tree.children['sha256:built'].mtime).to.equal(
				Math.floor(FROZEN_DATE / 1000),
			);
		});

		it('should treat mtime=0 as old, not default to current time', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:old', '', { tags: ['old:v1'] }),
			];
			const mtimes: LayerMtimes = new Map([['sha256:old', 0]]);

			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], mtimes);
			tk.reset();

			expect(tree.children['sha256:old'].mtime).to.equal(0);
		});
	});

	describe('sharedSize and uniqueSize', function () {
		it('should compute uniqueSize from SharedSize', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', {
					tags: ['app:latest'],
					size: 500000,
					sharedSize: 400000,
				}),
			];
			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], new Map());
			tk.reset();

			const node = tree.children['sha256:img1'];
			expect(node.size).to.equal(500000);
			expect(node.sharedSize).to.equal(400000);
			expect(node.uniqueSize).to.equal(100000);
		});

		it('should treat negative SharedSize as 0', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', {
					tags: ['app:latest'],
					size: 500000,
					sharedSize: -1,
				}),
			];
			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], new Map());
			tk.reset();

			const node = tree.children['sha256:img1'];
			expect(node.sharedSize).to.equal(0);
			expect(node.uniqueSize).to.equal(500000);
		});

		it('should default SharedSize 0 when not provided', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', {
					tags: ['app:latest'],
					size: 300000,
				}),
			];
			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], new Map());
			tk.reset();

			const node = tree.children['sha256:img1'];
			expect(node.sharedSize).to.equal(0);
			expect(node.uniqueSize).to.equal(300000);
		});

		it('should clamp uniqueSize to 0 when sharedSize exceeds size', function () {
			const images: ImageInfo[] = [
				makeImage('sha256:img1', '', {
					tags: ['app:latest'],
					size: 100000,
					sharedSize: 200000,
				}),
			];
			tk.freeze(FROZEN_DATE);
			const tree = createTree(images, [], new Map());
			tk.reset();

			const node = tree.children['sha256:img1'];
			expect(node.uniqueSize).to.equal(0);
		});
	});

	describe('dockerImageTree', function () {
		const engineError = (statusCode: number | undefined, message: string) =>
			Object.assign(new Error(message), { statusCode });

		it('should fall back to listing without shared sizes when the engine fails to compute them', async function () {
			const calls: any[] = [];
			const fakeDocker = {
				listImages: (opts: any) => {
					calls.push(opts);
					if (opts['shared-size']) {
						return Promise.reject(
							engineError(
								500,
								'(HTTP code 500) server error - layer sha256:abc was not found (corruption?)',
							),
						);
					}
					return Promise.resolve([
						makeImage('sha256:img1', '', {
							tags: ['app:latest'],
							size: 500000,
							sharedSize: -1,
						}),
					]);
				},
				listContainers: () => Promise.resolve([]),
			} as unknown as Docker;

			const tree = await dockerImageTree(fakeDocker, new Map());

			expect(calls).to.deep.equal([
				{ all: true, 'shared-size': true },
				{ all: true },
			]);
			const node = tree.children['sha256:img1'];
			expect(node.sharedSize).to.equal(0);
			expect(node.uniqueSize).to.equal(500000);
		});

		it('should not fall back when the request did not reach the engine', async function () {
			let calls = 0;
			const fakeDocker = {
				listImages: () => {
					calls++;
					return Promise.reject(engineError(undefined, 'connect ECONNREFUSED'));
				},
				listContainers: () => Promise.resolve([]),
			} as unknown as Docker;

			let error: Error | undefined;
			try {
				await dockerImageTree(fakeDocker, new Map());
			} catch (e: any) {
				error = e;
			}
			expect(error).to.have.property('message', 'connect ECONNREFUSED');
			expect(calls).to.equal(1);
		});

		it('should throw the error of the fallback listing if it fails too', async function () {
			const fakeDocker = {
				listImages: (opts: any) =>
					Promise.reject(
						engineError(
							500,
							opts['shared-size'] ? 'shared-size failed' : 'plain failed',
						),
					),
				listContainers: () => Promise.resolve([]),
			} as unknown as Docker;

			let error: Error | undefined;
			try {
				await dockerImageTree(fakeDocker, new Map());
			} catch (e: any) {
				error = e;
			}
			expect(error).to.have.property('message', 'plain failed');
		});
	});

	describe('isUsedByAContainer', function () {
		it('should only check direct ImageID, not ancestor images', function () {
			// A container's image is protected, but its parent/base is not
			// directly marked — protection comes from tree structure instead
			const images: ImageInfo[] = [
				makeImage('sha256:base', '', { tags: ['ubuntu:20.04'] }),
				makeImage('sha256:child', 'sha256:base', {
					tags: ['myapp:v1'],
				}),
			];
			const containers: ContainerInfo[] = [makeContainer('sha256:child')];
			const mtimes: LayerMtimes = new Map();

			const tree = createTree(images, containers, mtimes);

			const base = tree.children['sha256:base'];
			const child = base.children['sha256:child'];
			expect(child.isUsedByAContainer).to.be.true;
			// Base is NOT directly marked — relies on tree structure for protection
			expect(base.isUsedByAContainer).to.be.false;
		});
	});
});
