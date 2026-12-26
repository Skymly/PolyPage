import { describe, expect, it } from 'vitest';
import { splitGatewayBatches } from '../src/providers/native-host';

describe('native-host selected backend limits', () => {
  it('uses the lower configured and gateway limits while preserving order', () => {
    expect(
      splitGatewayBatches(
        ['aa', 'bbb', 'c', 'dddd'],
        10,
        20,
        { maxBatchItems: 2, maxBatchChars: 4 },
      ),
    ).toEqual([['aa'], ['bbb', 'c'], ['dddd']]);
  });

  it('rejects a single item that cannot fit the selected backend', () => {
    expect(() =>
      splitGatewayBatches(
        ['123456'],
        10,
        20,
        { maxBatchItems: 4, maxBatchChars: 5 },
      ),
    ).toThrow('超过本地网关后端上限');
  });

  it('keeps compatibility with old capability responses without limits', () => {
    expect(
      splitGatewayBatches(
        ['a', 'b'],
        2,
        10,
        { protocol: 1 },
      ),
    ).toEqual([['a', 'b']]);
  });
});

it.each([
  [2, 99, 99, 99], [99, 99, 2, 99],
  [99, 4, 99, 99], [99, 99, 99, 4],
])('honors each isolated limit [%i,%i,%i,%i]', (items, chars, maxBatchItems, maxBatchChars) => {
  expect(splitGatewayBatches(['aa','bb','cc','dd','ee'], items, chars, { maxBatchItems, maxBatchChars }))
    .toEqual([['aa','bb'], ['cc','dd'], ['ee']]);
});
