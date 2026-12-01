// Real-world eth_signTypedData_v4 payload shapes with realistic values, for pinning that size bounds never refuse genuine traffic.

export interface Eip712Field { name: string; type: string }
export interface Eip712Payload {
  domain: Record<string, unknown>;
  types: Record<string, Eip712Field[]>;
  primaryType: string;
  message: Record<string, unknown>;
}
export interface Eip712Fixture { chainId: number; typedData: Eip712Payload }

const A = (n: number): string => '0x' + n.toString(16).padStart(40, '0');
const U = (n: number | bigint): string => (typeof n === 'bigint' ? n.toString() : BigInt(n).toString());
const B32 = (n: number): string => '0x' + n.toString(16).padStart(64, '0');
const fields = (spec: string): Eip712Field[] =>
  spec.split(',').map((part) => {
    const [type, name] = part.trim().split(' ');
    return { name, type };
  });
const dom4 = (name: string, version: string, chainId: number, verifyingContract: string) => ({ name, version, chainId, verifyingContract });
const D4 = fields('string name,string version,uint256 chainId,address verifyingContract');
const D3 = fields('string name,uint256 chainId,address verifyingContract');

const PermitDetails = fields('address token,uint160 amount,uint48 expiration,uint48 nonce');
const TokenPermissions = fields('address token,uint256 amount');
const permit2Domain = { name: 'Permit2', chainId: 1, verifyingContract: '0x000000000022d473030f116ddee9f6b43ac78ba3' };
const details = (i: number) => ({ token: A(100 + i), amount: U(2n ** 160n - 1n), expiration: U(1.8e9), nonce: '0' });
const permitBatch = (n: number): Eip712Fixture => ({
  chainId: 1,
  typedData: {
    types: { EIP712Domain: D3, PermitBatch: fields('PermitDetails[] details,address spender,uint256 sigDeadline'), PermitDetails },
    primaryType: 'PermitBatch',
    domain: permit2Domain,
    message: { details: Array.from({ length: n }, (_, i) => details(i)), spender: A(3), sigDeadline: U(1.8e9) },
  },
});

const OrderInfo = fields('address reactor,address swapper,uint256 nonce,uint256 deadline,address additionalValidationContract,bytes additionalValidationData');
const orderInfo = { reactor: A(0x11), swapper: A(1), nonce: U(123456789), deadline: U(1.8e9), additionalValidationContract: A(0), additionalValidationData: '0x' };
const curve = { relativeBlocks: U(2n ** 200n), relativeAmounts: Array.from({ length: 16 }, (_, i) => U(-1000 * i)) };
const uniswapV3: Eip712Fixture = {
  chainId: 42161,
  typedData: {
    types: {
      EIP712Domain: D3,
      PermitWitnessTransferFrom: fields('TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline,V3DutchOrder witness'),
      TokenPermissions,
      V3DutchOrder: fields('OrderInfo info,address cosigner,uint256 startingBaseFee,V3DutchInput baseInput,V3DutchOutput[] baseOutputs'),
      OrderInfo,
      V3DutchInput: fields('address token,uint256 startAmount,NonlinearDutchDecay curve,uint256 maxAmount,uint256 adjustmentPerGweiBaseFee'),
      V3DutchOutput: fields('address token,uint256 startAmount,NonlinearDutchDecay curve,address recipient,uint256 minAmount,uint256 adjustmentPerGweiBaseFee'),
      NonlinearDutchDecay: fields('uint256 relativeBlocks,int256[] relativeAmounts'),
    },
    primaryType: 'PermitWitnessTransferFrom',
    domain: { ...permit2Domain, chainId: 42161 },
    message: {
      permitted: { token: A(5), amount: U(1e18) }, spender: A(0x11), nonce: U(1), deadline: U(1.8e9),
      witness: {
        info: orderInfo, cosigner: A(9), startingBaseFee: U(1e8),
        baseInput: { token: A(5), startAmount: U(1e18), curve, maxAmount: U(1e18), adjustmentPerGweiBaseFee: '0' },
        baseOutputs: [0, 1, 2].map((i) => ({ token: A(6), startAmount: U(3e9), curve, recipient: A(1 + i), minAmount: U(2.9e9), adjustmentPerGweiBaseFee: '0' })),
      },
    },
  },
};

const OfferItem = fields('uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount');
const ConsiderationItem = fields('uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount,address recipient');
const OrderComponents = fields('address offerer,address zone,OfferItem[] offer,ConsiderationItem[] consideration,uint8 orderType,uint256 startTime,uint256 endTime,bytes32 zoneHash,uint256 salt,bytes32 conduitKey,uint256 counter');
const seaportDomain = dom4('Seaport', '1.6', 1, '0x0000000000000068f116a894984e2db1123eb395');
const order = (i: number) => ({
  offerer: A(1), zone: A(0x4e),
  offer: [{ itemType: 2, token: A(0xbc4c), identifierOrCriteria: U(1000 + i), startAmount: '1', endAmount: '1' }],
  consideration: [0, 1, 2].map((j) => ({ itemType: 0, token: A(0), identifierOrCriteria: '0', startAmount: U(9.75e17), endAmount: U(9.75e17), recipient: A(1 + j) })),
  orderType: 0, startTime: U(1.7e9), endTime: U(1.8e9), zoneHash: B32(0), salt: B32(0x3d958fe2 + i), conduitKey: B32(0x7b02230091), counter: '0',
});
const emptyOrder = { offerer: A(0), zone: A(0), offer: [], consideration: [], orderType: 0, startTime: '0', endTime: '0', zoneHash: B32(0), salt: '0', conduitKey: B32(0), counter: '0' };

/** A Seaport bulk listing: a 2^height order tree, `real` of whose leaves are orders and the rest padding. */
export function seaportBulk(height: number, real: number): Eip712Fixture {
  let level: unknown[] = Array.from({ length: 2 ** height }, (_, i) => (i < real ? order(i) : emptyOrder));
  while (level.length > 2) {
    const next: unknown[] = [];
    for (let i = 0; i < level.length; i += 2) next.push([level[i], level[i + 1]]);
    level = next;
  }
  return {
    chainId: 1,
    typedData: {
      types: { EIP712Domain: D4, BulkOrder: [{ name: 'tree', type: 'OrderComponents' + '[2]'.repeat(height) }], OrderComponents, OfferItem, ConsiderationItem },
      primaryType: 'BulkOrder',
      domain: seaportDomain,
      message: { tree: level },
    },
  };
}

const safeTx = (dataBytes: number): Eip712Fixture => ({
  chainId: 1,
  typedData: {
    types: {
      EIP712Domain: fields('uint256 chainId,address verifyingContract'),
      SafeTx: fields('address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce'),
    },
    primaryType: 'SafeTx',
    domain: { chainId: 1, verifyingContract: A(0x5afe) },
    message: { to: A(0x40a2), value: '0', data: '0x' + 'ab'.repeat(dataBytes), operation: 1, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: A(0), refundReceiver: A(0), nonce: '42' },
  },
});

const BlurOrder = fields('address trader,uint8 side,address matchingPolicy,address collection,uint256 tokenId,uint256 amount,address paymentToken,uint256 price,uint256 listingTime,uint256 expirationTime,Fee[] fees,uint256 salt,bytes extraParams,uint256 nonce');
const blurOrder = { trader: A(1), side: 1, matchingPolicy: A(0x77), collection: A(0xbc), tokenId: '1', amount: '1', paymentToken: A(0), price: U(1e18), listingTime: U(1.7e9), expirationTime: U(1.8e9), fees: [{ rate: 50, recipient: A(3) }, { rate: 250, recipient: A(4) }], salt: U(2n ** 120n), extraParams: '0x01', nonce: '0' };
const blurDomain = dom4('Blur Exchange', '1.0', 1, '0x000000000000ad05ccc4f10045630fb830b95127');
const hyperliquidDomain = dom4('HyperliquidSignTransaction', '1', 421614, A(0));

export const REAL_WORLD_PAYLOADS: Record<string, Eip712Fixture> = {
  'EIP-2612 Permit': {
    chainId: 1,
    typedData: {
      types: { EIP712Domain: D4, Permit: fields('address owner,address spender,uint256 value,uint256 nonce,uint256 deadline') },
      primaryType: 'Permit',
      domain: dom4('USD Coin', '2', 1, A(0xa0b8)),
      message: { owner: A(1), spender: A(2), value: U(1e18), nonce: '0', deadline: U(1e10) },
    },
  },
  'Permit2 PermitBatch x10': permitBatch(10),
  'Permit2 PermitBatch x100': permitBatch(100),
  'UniswapX V3 Dutch order via a Permit2 witness': uniswapV3,
  'ERC-7739 TypedDataSign wrapping a UniswapX order': {
    chainId: 42161,
    typedData: {
      ...uniswapV3.typedData,
      types: { ...uniswapV3.typedData.types, TypedDataSign: fields('PermitWitnessTransferFrom contents,string name,string version,uint256 chainId,address verifyingContract,bytes32 salt') },
      primaryType: 'TypedDataSign',
      message: { contents: uniswapV3.typedData.message, name: 'SmartAccount', version: '1', chainId: '42161', verifyingContract: A(0x77), salt: B32(0) },
    },
  },
  'Seaport OrderComponents': {
    chainId: 1,
    typedData: { types: { EIP712Domain: D4, OrderComponents, OfferItem, ConsiderationItem }, primaryType: 'OrderComponents', domain: seaportDomain, message: order(0) },
  },
  'Seaport bulk listing, 30 of 32': seaportBulk(5, 30),
  'Seaport bulk listing, 64 of 64': seaportBulk(6, 64),
  'Seaport bulk listing, 58 of 128 (largest under 100 KB)': seaportBulk(7, 58),
  'Safe SafeTx with 45 KB of MultiSend data': safeTx(45_000),
  'ERC-4337 PackedUserOperation': {
    chainId: 1,
    typedData: {
      types: { EIP712Domain: D4, PackedUserOperation: fields('address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData') },
      primaryType: 'PackedUserOperation',
      domain: dom4('ERC4337', '1', 1, '0x4337084d9e255ff0702461cf8895ce9e3b5ff108'),
      message: { sender: A(0xaa), nonce: '0', initCode: '0x', callData: '0x' + 'cd'.repeat(600), accountGasLimits: B32(5), preVerificationGas: '50000', gasFees: B32(7), paymasterAndData: '0x' },
    },
  },
  'Hyperliquid SendAsset (a colon in the type name)': {
    chainId: 421614,
    typedData: {
      types: { EIP712Domain: D4, 'HyperliquidTransaction:SendAsset': fields('string hyperliquidChain,address payloadMultiSigUser,address outerSigner,string destination,string sourceDex,string destinationDex,string token,string amount,string fromSubAccount,uint64 nonce') },
      primaryType: 'HyperliquidTransaction:SendAsset',
      domain: hyperliquidDomain,
      message: { hyperliquidChain: 'Mainnet', payloadMultiSigUser: A(7), outerSigner: A(8), destination: A(2), sourceDex: '', destinationDex: 'spot', token: 'USDC', amount: '10', fromSubAccount: '', nonce: 1764000000000 },
    },
  },
  'Blur OracleOrder': {
    chainId: 1,
    typedData: {
      types: { EIP712Domain: D4, OracleOrder: fields('Order order,uint256 blockNumber'), Order: BlurOrder, Fee: fields('uint16 rate,address recipient') },
      primaryType: 'OracleOrder',
      domain: blurDomain,
      message: { order: blurOrder, blockNumber: '19000000' },
    },
  },
  'EIP-712 spec Mail': {
    chainId: 1,
    typedData: {
      types: { EIP712Domain: D4, Person: fields('string name,address[] wallets'), Mail: fields('Person from,Person[] to,string contents'), Group: fields('string name,Person[] members') },
      primaryType: 'Mail',
      domain: dom4('Ether Mail', '1', 1, '0xcccccccccccccccccccccccccccccccccccccccc'),
      message: { from: { name: 'Cow', wallets: [A(1), A(2)] }, to: [{ name: 'Bob', wallets: [A(3), A(4), A(5)] }], contents: 'Hello, Bob!' },
    },
  },
};
