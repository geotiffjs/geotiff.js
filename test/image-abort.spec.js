/* eslint-disable no-unused-expressions */
import { expect } from 'chai';
import AbortController from 'node-abort-controller';

import { fromArrayBuffer, GeoTIFF, MultiGeoTIFF, writeArrayBuffer } from '../dist-module/geotiff.js';
import { fieldTypes } from '../dist-module/globals.js';
import { BlockedSource } from '../dist-module/source/blockedsource.js';
import { AbortError, wait } from '../dist-module/utils.js';

async function fixture({ blocked = false, pauseUnsignalled = false } = {}) {
  const bytes = writeArrayBuffer([7], { width: 1, height: 1 });
  const tiff = await fromArrayBuffer(bytes);
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let resume;
  const resumed = new Promise((resolve) => {
    resume = resolve;
  });
  let cancelled = false;
  let requests = 0;

  const read = async ({ offset, length }, signal) => {
    requests++;
    if (requests === 1) {
      entered(signal);
      if (signal) {
        await new Promise((resolve, reject) => {
          const abort = () => {
            cancelled = true;
            reject(blocked
              ? new DOMException('Request was aborted', 'AbortError')
              : new AbortError('Request was aborted'));
          };
          if (signal.aborted) {
            abort();
          } else {
            signal.addEventListener('abort', abort, { once: true });
          }
        });
      } else if (pauseUnsignalled) {
        await resumed;
      }
    }
    return { offset, data: bytes.slice(offset, offset + length) };
  };
  const source = blocked
    ? new BlockedSource({ fileSize: bytes.byteLength, fetchSlice: read }, { blockSize: 1024 })
    : {
      fetch: async (slices, signal) => Promise.all(
        slices.map(async (slice) => (await read(slice, signal)).data),
      ),
    };
  return {
    tiff: new GeoTIFF(source, tiff.littleEndian, tiff.bigTiff, tiff.firstIFDOffset),
    started,
    resume,
    wasCancelled: () => cancelled,
    requests: () => requests,
  };
}

describe('getImage abort signals', () => {
  it('passes cancellation to directory reads and permits retries', async () => {
    const { tiff, started, wasCancelled, requests } = await fixture();
    const controller = new AbortController();
    const image = tiff.getImage(0, controller.signal);
    const result = image.catch((error) => error);
    const signal = await started;
    controller.abort();

    expect(signal).to.equal(controller.signal);
    const error = await result;
    expect(error).to.be.instanceOf(AbortError);
    expect(wasCancelled()).to.be.true;

    expect((await tiff.getImage()).getWidth()).to.equal(1);
    expect((await tiff.getImage()).getWidth()).to.equal(1);
    expect(requests()).to.equal(2);
  });

  it('does not cancel an independent reader waiting for the same block', async () => {
    const { tiff, started } = await fixture({ blocked: true });
    const controller = new AbortController();
    const result = tiff.getImage(0, controller.signal).catch((error) => error);
    await started;
    const image = tiff.getImage();
    controller.abort();

    const error = await result;
    expect(error).to.be.instanceOf(AbortError);
    expect((await image).getWidth()).to.equal(1);
  });

  it('passes cancellation through to a multi-file image lookup', async () => {
    const { tiff, started } = await fixture();
    const multi = new MultiGeoTIFF(tiff, []);
    const controller = new AbortController();
    const result = multi.getImage(0, controller.signal).catch((error) => error);
    const signal = await started;
    controller.abort();

    expect(signal).to.equal(controller.signal);
    expect(await result).to.be.instanceOf(AbortError);
    expect((await multi.getImage()).getWidth()).to.equal(1);
  });

  it('can stop waiting without aborting a directory read that was already shared', async () => {
    const { tiff, started, resume, requests } = await fixture({ pauseUnsignalled: true });
    const first = tiff.getImage();
    await started;
    const controller = new AbortController();
    const result = tiff.getImage(0, controller.signal).catch((error) => error);
    controller.abort();

    try {
      const error = await Promise.race([result, wait()]);
      expect(error).to.be.instanceOf(AbortError);
    } finally {
      resume();
    }
    expect((await first).getWidth()).to.equal(1);
    expect(requests()).to.equal(1);
  });

  it('does not start reads for a pre-aborted caller', async () => {
    const { tiff, requests } = await fixture();
    const controller = new AbortController();
    controller.abort();

    const error = await tiff.getImage(0, controller.signal).catch((failure) => failure);
    expect(error).to.be.instanceOf(AbortError);
    expect(requests()).to.equal(0);
  });
});

// Builds a TIFF whose directories only hold an ImageWidth of index + 1. `next` lists the index of
// the directory that follows each one, or null at the end of the chain.
function chainedTiff(next, onRead = () => {}) {
  const directorySize = 18; // entry count, one entry, offset of the next directory
  const offsetOf = (index) => (index === null ? 0 : 8 + (index * directorySize));
  const view = new DataView(new ArrayBuffer(offsetOf(next.length)));
  next.forEach((nextIndex, index) => {
    const offset = offsetOf(index);
    view.setUint16(offset, 1, true);
    view.setUint16(offset + 2, 256, true);
    view.setUint16(offset + 4, fieldTypes.SHORT, true);
    view.setUint32(offset + 6, 1, true);
    view.setUint16(offset + 10, index + 1, true);
    view.setUint32(offset + 14, offsetOf(nextIndex), true);
  });

  let reads = 0;
  const source = {
    fetch: async ([{ offset, length }]) => {
      reads++;
      if (reads > 50) {
        throw new Error('Too many reads');
      }
      onRead(reads);
      return [view.buffer.slice(offset, offset + length)];
    },
  };
  return new GeoTIFF(source, true, false, offsetOf(0));
}

describe('image directory chains', () => {
  [true, false].forEach((cancel) => {
    it(`can read a later image again after its read ${cancel ? 'was cancelled' : 'failed'}`, async () => {
      const controller = new AbortController();
      const tiff = chainedTiff([1, null], (reads) => {
        if (reads === 2) {
          if (cancel) {
            controller.abort();
          }
          throw new Error('Read failed');
        }
      });

      const error = await tiff.getImage(1, controller.signal).catch((failure) => failure);
      expect(error.message).to.equal(cancel ? 'Request was aborted' : 'Read failed');
      expect((await tiff.getImage(1)).getWidth()).to.equal(2);
    });
  });

  it('can be read by overlapping callers', async () => {
    const tiff = chainedTiff([1, 2, null]);
    const { signal } = new AbortController();
    const images = await Promise.all([
      tiff.getImage(1, signal),
      tiff.getImage(1, signal),
      tiff.getImage(2),
      tiff.getImage(2, signal),
    ]);
    expect(images.map((image) => image.getWidth())).to.deep.equal([2, 2, 3, 3]);
  });

  [undefined, new AbortController().signal].forEach((signal) => {
    it(`are rejected when cyclic ${signal ? 'with' : 'without'} a signal`, async () => {
      const errorOf = (promise) => promise.then(() => null, (error) => error.message);
      const message = 'Invalid TIFF: cyclic IFD chain at byte offset';

      expect(await errorOf(chainedTiff([1, 0]).getImage(2, signal))).to.equal(`${message} 8`);
      expect(await errorOf(chainedTiff([1, 2, 1]).getImageCount(signal))).to.equal(`${message} 26`);
      const multi = new MultiGeoTIFF(chainedTiff([null]), [chainedTiff([1, 2, 1])]);
      expect(await errorOf(multi.getImage(0, signal))).to.equal(`${message} 26`);
    });
  });
});
