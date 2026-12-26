import { expect } from 'chai';

import { fromArrayBuffer, GeoTIFFImage, MultiGeoTIFF, writeArrayBuffer } from '../dist-module/geotiff.js';
import { ImageFileDirectory } from '../dist-module/imagefiledirectory.js';

describe('GeoTIFFImage georeferencing', () => {
  it('should compute origin, resolution, and bbox for ModelTiepoint at (0, 0, 0)', async () => {
    const buffer = await writeArrayBuffer(new Uint8Array(16), {
      width: 4,
      height: 4,
      ModelTiepoint: [0, 0, 0, 500000, 4500000, 0],
      ModelPixelScale: [10, 10, 0],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 0]);
    expect(image.getResolution()).to.deep.equal([10, -10, 0]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4499960, 500040, 4500000]);
  });

  it('should compute origin, resolution, bbox, and readRasters for non-zero ModelTiepoint raster coords', async () => {
    const width = 4;
    const height = 4;
    const values = new Uint8Array(width * height);
    for (let i = 0; i < values.length; ++i) {
      values[i] = i + 1;
    }
    // Tie point at raster (I=100, J=50, K=2) -> model (501000, 4499500, 120) with scale (10, 10, 5)
    // Origin at (0, 0, 0) = (500000, 4500000, 110)
    const buffer = await writeArrayBuffer(values, {
      width,
      height,
      ModelTiepoint: [100, 50, 2, 501000, 4499500, 120],
      ModelPixelScale: [10, 10, 5],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 110]);
    expect(image.getResolution()).to.deep.equal([10, -10, 5]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4499960, 500040, 4500000]);

    // Read top-left pixel [0, 0, 1, 1] via bbox
    const raster = await tiff.readRasters({ bbox: [500000, 4499990, 500010, 4500000] });
    expect(Array.from(raster[0])).to.deep.equal([1]);
  });

  it('should handle fractional ModelTiepoint raster coordinates', async () => {
    const buffer = await writeArrayBuffer(new Uint8Array(4), {
      width: 2,
      height: 2,
      ModelTiepoint: [0.5, 0.5, 0, 500005, 4499995, 0],
      ModelPixelScale: [10, 10, 0],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 0]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4499980, 500020, 4500000]);
  });

  it('should handle ModelTiepoint without ModelPixelScale edge cases', () => {
    // (0, 0, 0) tie point without ModelPixelScale still returns [X, Y, Z]
    const zeroIfd = new ImageFileDirectory(new Map([
      [256, 10],
      [257, 10],
      [33922, new Float64Array([0, 0, 0, 500000, 4500000, 0])],
    ]), new Map(), new Map(), 0);
    const zeroImg = new GeoTIFFImage(zeroIfd, true, false, null);
    expect(zeroImg.getOrigin()).to.deep.equal([500000, 4500000, 0]);

    // Non-zero (I, J, K) tie point without ModelPixelScale or ModelTransformation throws
    const nonZeroIfd = new ImageFileDirectory(new Map([
      [256, 10],
      [257, 10],
      [33922, new Float64Array([10, 5, 0, 500100, 4499950, 0])],
    ]), new Map(), new Map(), 0);
    const nonZeroImg = new GeoTIFFImage(nonZeroIfd, true, false, null);
    expect(() => nonZeroImg.getOrigin()).to.throw('The image does not have an affine transformation.');

    // Tie point without ModelPixelScale falls back to ModelTransformation when present
    const fallbackIfd = new ImageFileDirectory(new Map([
      [256, 10],
      [257, 10],
      [33922, new Float64Array([10, 5, 0, 500100, 4499950, 0])],
      [34264, new Float64Array([
        10, 0, 0, 500000,
        0, -10, 0, 4500000,
        0, 0, 0, 0,
        0, 0, 0, 1,
      ])],
    ]), new Map(), new Map(), 0);
    const fallbackImg = new GeoTIFFImage(fallbackIfd, true, false, null);
    expect(fallbackImg.getOrigin()).to.deep.equal([500000, 4500000, 0]);
  });

  it('should compute origin, resolution, bbox, and readRasters for axis-aligned north-up ModelTransformation', async () => {
    const width = 4;
    const height = 4;
    const values = new Uint8Array(width * height);
    for (let i = 0; i < values.length; ++i) {
      values[i] = i + 1;
    }
    const buffer = await writeArrayBuffer(values, {
      width,
      height,
      ModelTransformation: [
        10, 0, 0, 500000,
        0, -10, 0, 4500000,
        0, 0, 0, 0,
        0, 0, 0, 1,
      ],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 0]);
    expect(image.getResolution()).to.deep.equal([10, -10, 0]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4499960, 500040, 4500000]);
    expect(image.getBoundingBox(true)).to.deep.equal([500000, 4499960, 500040, 4500000]);

    // Read bottom-right pixel [3, 3, 4, 4] via bbox
    const raster = await tiff.readRasters({ bbox: [500030, 4499960, 500040, 4499970] });
    expect(Array.from(raster[0])).to.deep.equal([16]);

    // Verify overview resolution derivation via referenceImage
    const overviewIfd = new ImageFileDirectory(new Map([
      [256, 2],
      [257, 2],
    ]), new Map(), new Map(), 0);
    const overviewImg = new GeoTIFFImage(overviewIfd, true, false, null);
    expect(overviewImg.getResolution(image)).to.deep.equal([20, -20, 0]);
  });

  it('should compute resolution and bbox for axis-aligned south-up ModelTransformation', async () => {
    const buffer = await writeArrayBuffer(new Uint8Array(16), {
      width: 4,
      height: 4,
      ModelTransformation: [
        10, 0, 0, 500000,
        0, 10, 0, 4500000,
        0, 0, 0, 0,
        0, 0, 0, 1,
      ],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 0]);
    expect(image.getResolution()).to.deep.equal([10, 10, 0]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4500000, 500040, 4500040]);
    expect(image.getBoundingBox(true)).to.deep.equal([500000, 4500000, 500040, 4500040]);
  });

  it('should compute resolution and bbox for rotated ModelTransformation', async () => {
    // 3-4-5 right triangle rotation with pixel size 10: a=6, b=8, e=8, f=-6
    const buffer = await writeArrayBuffer(new Uint8Array(100), {
      width: 10,
      height: 10,
      ModelTransformation: [
        6, 8, 0, 500000,
        8, -6, 0, 4500000,
        0, 0, 0, 0,
        0, 0, 0, 1,
      ],
      ProjectedCSTypeGeoKey: 32632,
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
    });
    const tiff = await fromArrayBuffer(buffer);
    const image = await tiff.getImage();

    expect(image.getOrigin()).to.deep.equal([500000, 4500000, 0]);
    expect(image.getResolution()).to.deep.equal([10, -10, 0]);
    expect(image.getBoundingBox()).to.deep.equal([500000, 4499940, 500140, 4500080]);
    expect(image.getBoundingBox(true)).to.deep.equal([500000, 4499900, 500100, 4500000]);
  });
});

describe('GeoTIFFImage sub-images', () => {
  // every image gets its own block: IFD first, then the SubIFDs offsets (far enough
  // from the IFD to be deferred) and the pixels
  const blockSize = 8192;
  const subIFDsPosition = 6000;
  const pixelPosition = 7000;

  /**
   * Creates a TIFF with square 8 bit images, each filled with a single value.
   * @param {{size: number, value: number, subImages?: object[]}} root the first image
   */
  function createTiff(root, { bigTiff = false, littleEndian = true } = {}) {
    const images = [];
    const collect = (image) => {
      images.push(image);
      (image.subImages || []).forEach(collect);
    };
    collect(root);
    const offsetOf = (image) => (images.indexOf(image) + 1) * blockSize;

    const buffer = new ArrayBuffer((images.length + 1) * blockSize);
    const view = new DataView(buffer);
    const setShort = (position, value) => view.setUint16(position, value, littleEndian);
    const setLong = (position, value) => view.setUint32(position, value, littleEndian);
    // all values fit 32 bits, so for BigTIFF only the lower half of the 64 bits is written
    const setOffset = (position, value) => setLong(position + (bigTiff && !littleEndian ? 4 : 0), value);
    const offsetSize = bigTiff ? 8 : 4;

    view.setUint16(0, littleEndian ? 0x4949 : 0x4D4D);
    setShort(2, bigTiff ? 43 : 42);
    if (bigTiff) {
      setShort(4, offsetSize);
    }
    setOffset(bigTiff ? 8 : 4, offsetOf(root));

    for (const image of images) {
      const start = offsetOf(image);
      const { size, value, subImages = [] } = image;
      const entries = [[256, 3, 1, size], [257, 3, 1, size], [258, 3, 1, 8], [259, 3, 1, 1], [262, 3, 1, 1],
        [273, 4, 1, start + pixelPosition], [277, 3, 1, 1], [278, 3, 1, size], [279, 4, 1, size * size]];
      if (subImages.length > 0) {
        const subIFDs = subImages.map(offsetOf);
        subIFDs.forEach((offset, i) => setOffset(start + subIFDsPosition + (i * offsetSize), offset));
        entries.push([330, bigTiff ? 18 : 13, subIFDs.length,
          subIFDs.length === 1 ? subIFDs[0] : start + subIFDsPosition]);
      }

      let position = start;
      if (bigTiff) {
        setOffset(position, entries.length);
      } else {
        setShort(position, entries.length);
      }
      position += bigTiff ? 8 : 2;
      for (const [tag, type, count, entryValue] of entries) {
        setShort(position, tag);
        setShort(position + 2, type);
        setOffset(position + 4, count);
        const valuePosition = position + 4 + offsetSize;
        if (type === 3) {
          setShort(valuePosition, entryValue);
        } else if (type === 4) {
          setLong(valuePosition, entryValue);
        } else {
          setOffset(valuePosition, entryValue);
        }
        position = valuePosition + offsetSize;
      }
      new Uint8Array(buffer, start + pixelPosition, size * size).fill(value);
    }
    return buffer;
  }

  async function expectImage(image, size, value) {
    expect(image).to.be.an.instanceof(GeoTIFFImage);
    expect(image.getWidth()).to.equal(size);
    expect(image.getHeight()).to.equal(size);
    const [band] = await image.readRasters();
    expect(Array.from(band)).to.deep.equal(new Array(size * size).fill(value));
  }

  const pyramid = { size: 4, value: 1, subImages: [{ size: 2, value: 2 }, { size: 1, value: 3 }] };

  for (const [name, options] of [
    ['a TIFF', {}],
    ['a big-endian TIFF', { littleEndian: false }],
    ['a BigTIFF', { bigTiff: true }],
    ['a big-endian BigTIFF', { bigTiff: true, littleEndian: false }],
  ]) {
    it(`should read the images in the SubIFDs of ${name}`, async () => {
      const tiff = await fromArrayBuffer(createTiff(pyramid, options));
      expect(await tiff.getImageCount()).to.equal(1);

      const image = await tiff.getImage();
      await expectImage(image, 4, 1);
      expect(await image.getSubImageCount()).to.equal(2);
      await expectImage(await image.getSubImage(), 2, 2);
      await expectImage(await image.getSubImage(1), 1, 3);
    });
  }

  it('should read nested SubIFDs', async () => {
    const tiff = await fromArrayBuffer(createTiff({
      size: 4, value: 1, subImages: [{ size: 2, value: 2, subImages: [{ size: 1, value: 3 }] }],
    }));
    const image = await tiff.getImage();
    const subImage = await image.getSubImage();
    await expectImage(subImage, 2, 2);
    expect(await subImage.getSubImageCount()).to.equal(1);
    await expectImage(await subImage.getSubImage(), 1, 3);
  });

  it('should read the SubIFDs of files with external overviews', async () => {
    const [main, overview] = await Promise.all([
      createTiff(pyramid),
      createTiff({ size: 2, value: 5, subImages: [{ size: 1, value: 6 }] }, { bigTiff: true }),
    ].map((buffer) => fromArrayBuffer(buffer)));
    const tiff = new MultiGeoTIFF(main, [overview]);
    await expectImage(await (await tiff.getImage(0)).getSubImage(1), 1, 3);
    await expectImage(await (await tiff.getImage(1)).getSubImage(), 1, 6);
  });

  it('should reject an index without a sub-image', async () => {
    const withSubImages = await (await fromArrayBuffer(createTiff(pyramid))).getImage();
    const without = await (await fromArrayBuffer(createTiff({ size: 4, value: 1 }))).getImage();
    expect(await without.getSubImageCount()).to.equal(0);

    for (const [image, index] of [[withSubImages, 2], [without, 0]]) {
      let error;
      try {
        await image.getSubImage(index);
      } catch (err) {
        error = err;
      }
      expect(error).to.be.an.instanceof(RangeError);
      expect(error.message).to.equal(`No sub-image at index ${index}`);
    }
  });
});
