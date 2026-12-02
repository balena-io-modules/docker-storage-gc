import type Docker from 'dockerode';
import { expect } from 'chai';
import type { RemovalType } from '../build/index';
import DockerGC from '../build/index';
import { makeImage } from './lib/common';

describe('metrics', function () {
	it('should record the gc run time even if listing images fails', async function () {
		const gc = new DockerGC();
		Object.assign(gc, {
			docker: {
				listImages: () => Promise.reject(new Error('listImages failed')),
				listContainers: () => Promise.resolve([]),
			} as unknown as Docker,
		});
		const runTimes: number[] = [];
		gc.metrics.on('gcRunTime', (duration) => runTimes.push(duration));
		const numberToRemove: number[] = [];
		gc.metrics.on('numberImagesToRemove', (n) => numberToRemove.push(n));
		let error: Error | undefined;
		try {
			await gc.garbageCollect(1);
		} catch (err: any) {
			error = err;
		}
		expect(error).to.have.property('message', 'listImages failed');
		expect(runTimes).to.have.length(1);
		expect(numberToRemove).to.deep.equal([]);
	});

	it('should type the event listener arguments', function () {
		const gc = new DockerGC();
		// These are compile time checks, ensuring the listeners receive the correct types
		gc.metrics.on('imageRemoved', (removalType) => {
			const t: RemovalType = removalType;
			return t;
		});
		gc.metrics.on('imageRemovalError', (statusCode) => {
			const code: number | undefined = statusCode;
			return code;
		});
		expect(gc.metrics.listenerCount('imageRemoved')).to.equal(1);
	});

	it('should record the number of images removed', async function () {
		const gc = new DockerGC();
		Object.assign(gc, {
			docker: {
				listImages: () =>
					Promise.resolve(['a', 'b', 'c'].map((id) => makeImage(id, ''))),
				listContainers: () => Promise.resolve([]),
				getImage: (ref: string) => ({
					remove: () =>
						ref === 'b'
							? Promise.reject(
									Object.assign(new Error('conflict'), { statusCode: 409 }),
								)
							: Promise.resolve([{ Deleted: ref }]),
				}),
			} as unknown as Docker,
			currentMtimes: new Map([
				['a', 0],
				['b', 1],
				['c', 2],
			]),
		});
		const numberRemoved: number[] = [];
		gc.metrics.on('numberImagesRemoved', (n) => numberRemoved.push(n));
		// `b` has dependent children, so it is attempted but not removed
		await gc.garbageCollect(Infinity);
		expect(numberRemoved).to.deep.equal([2]);
	});

	it('should record the number of images to remove before removing any', async function () {
		const events: string[] = [];
		const gc = new DockerGC();
		Object.assign(gc, {
			docker: {
				listImages: () =>
					Promise.resolve(['a', 'b', 'c'].map((id) => makeImage(id, ''))),
				listContainers: () => Promise.resolve([]),
				getImage: (ref: string) => ({
					remove: () => {
						events.push(`remove ${ref}`);
						return ref === 'b'
							? Promise.reject(
									Object.assign(new Error('conflict'), { statusCode: 409 }),
								)
							: Promise.resolve([{ Deleted: ref }]);
					},
				}),
			} as unknown as Docker,
			currentMtimes: new Map([
				['a', 0],
				['b', 1],
				['c', 2],
			]),
		});
		gc.metrics.on('numberImagesToRemove', (n) =>
			events.push(`numberImagesToRemove ${n}`),
		);
		// Every image is planned for removal, including `b`, whose removal fails
		await gc.garbageCollect(Infinity);
		expect(events).to.deep.equal([
			'numberImagesToRemove 3',
			'remove a',
			'remove b',
			'remove c',
		]);
	});

	it('should plan to remove only enough images to reclaim the space', async function () {
		const gc = new DockerGC();
		Object.assign(gc, {
			docker: {
				listImages: () =>
					Promise.resolve(['a', 'b', 'c'].map((id) => makeImage(id, ''))),
				listContainers: () => Promise.resolve([]),
				getImage: (ref: string) => ({
					remove: () => Promise.resolve([{ Deleted: ref }]),
				}),
			} as unknown as Docker,
			currentMtimes: new Map([
				['a', 0],
				['b', 1],
				['c', 2],
			]),
		});
		const numberToRemove: number[] = [];
		gc.metrics.on('numberImagesToRemove', (n) => numberToRemove.push(n));
		// Each image is 100000 bytes, so two images reclaim 150000 bytes
		await gc.garbageCollect(150000);
		expect(numberToRemove).to.deep.equal([2]);
	});
});
