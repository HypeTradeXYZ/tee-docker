import { bufferConfigFromEnv } from '../src/session/buffer-config';

describe('bufferConfigFromEnv', () => {
  it('refills a one-wallet buffer once it is empty', () => {
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '1' })).toEqual({ enabled: true, batchSize: 1, lowWatermark: 1 });
  });

  it('refills larger buffers at half, clamps the batch, and stays off when unset or invalid', () => {
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '50' })).toEqual({ enabled: true, batchSize: 50, lowWatermark: 25 });
    expect(bufferConfigFromEnv({ BUFFER_SIZE: '5000' })).toEqual({ enabled: true, batchSize: 500, lowWatermark: 250 });
    for (const value of [undefined, '0', '-3', '1.5', 'many']) {
      expect(bufferConfigFromEnv(value === undefined ? {} : { BUFFER_SIZE: value })).toEqual({
        enabled: false, batchSize: 0, lowWatermark: 0,
      });
    }
  });
});
