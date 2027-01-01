import { expect } from 'chai';

import { fromArrayBuffer, GeoTIFFImage, writeArrayBuffer } from '../dist-module/geotiff.js';
import { ImageFileDirectory } from '../dist-module/imagefiledirectory.js';

describe('GeoTIFFImage bilinear resampling', () => {
  it('should exclude declared no-data samples and renormalize the remaining weights', async () => {
    const values = new Uint8Array([0, 10, 20, 30]);
    const options = { width: 4, height: 4, resampleMethod: 'bilinear' };
    const buffer = await writeArrayBuffer(values, { width: 2, height: 2, GDAL_NODATA: '0' });
    const tiff = await fromArrayBuffer(buffer);
    const [raster] = await tiff.readRasters(options);

    expect(raster[0]).to.equal(0);
    expect(raster[1]).to.equal(10);
    expect(raster[5]).to.equal(20);

    const untagged = await fromArrayBuffer(await writeArrayBuffer(values, { width: 2, height: 2 }));
    const [unmasked] = await untagged.readRasters(options);
    expect(unmasked[5]).to.equal(15);
  });

  it('should handle NaN independently for each interleaved sample', async () => {
    const values = new Float32Array([NaN, 0, NaN, 10, 20, 20, 30, 30]);
    const buffer = await writeArrayBuffer(values, {
      width: 2, height: 2, SamplesPerPixel: 2, GDAL_NODATA: 'nan',
    });
    const tiff = await fromArrayBuffer(buffer);
    const raster = await tiff.readRasters({
      width: 4, height: 4, interleave: true, resampleMethod: 'linear',
    });

    expect(Number.isNaN(raster[2])).to.equal(true);
    expect(raster[10]).to.equal(25);
    expect(raster[11]).to.equal(15);
  });

  it('should match a decimal no-data tag at the precision of Float32 samples', async () => {
    const values = new Float32Array([-999.9, 10, 20, 30]);
    const buffer = await writeArrayBuffer(values, { width: 2, height: 2, GDAL_NODATA: '-999.9' });
    const tiff = await fromArrayBuffer(buffer);
    const [raster] = await tiff.readRasters({ width: 4, height: 4, resampleMethod: 'bilinear' });
    expect(raster[0]).to.equal(values[0]);
    expect(raster[5]).to.equal(20);
  });

  it('should not round integer samples to a neighbouring value', async () => {
    const read = async (values, noData, size, interleave) => {
      const buffer = await writeArrayBuffer(new Uint8Array(values), { width: 2, height: 2, GDAL_NODATA: noData });
      const tiff = await fromArrayBuffer(buffer);
      const result = await tiff.readRasters({ width: size, height: size, resampleMethod: 'bilinear', interleave });
      return interleave ? result : result[0];
    };

    for (const interleave of [false, true]) {
      // one contributing sample
      expect((await read([3, 2, 2, 2], '2', 3, interleave))[1]).to.equal(3);
      expect((await read([255, 0, 0, 0], '0', 5, interleave))[2]).to.equal(255);
      for (let size = 3; size <= 12; ++size) {
        // equal samples next to a missing one, which only remains where no other sample contributes
        const expected = Array.from({ length: size * size }, (_, i) => (
          2 * (i % size) >= size && 2 * Math.floor(i / size) >= size ? 2 : 3
        ));
        expect(Array.from(await read([3, 3, 3, 2], '2', size, interleave))).to.deep.equal(expected);
        // a neighbour without any weight
        expect((await read([3, 1, 2, 2], '2', size, interleave))[size]).to.equal(3);
      }
    }
  });
});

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
