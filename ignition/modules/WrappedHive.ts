import { buildModule } from '@nomicfoundation/hardhat-ignition/modules'

/** Both tokens with the same operators. No default values, so none can be forgotten */
export default buildModule('WrappedHive', (m) => {
  const signers =
    m.getParameter<{ username: string; addr: string }[]>('signers')
  const threshold = m.getParameter<number>('threshold')
  const deploy = (symbol: 'HIVE' | 'HBD') =>
    m.contract(
      'WrappedHive',
      [`Wrapped ${symbol}`, `w${symbol}`, signers, threshold],
      { id: `w${symbol}` }
    )
  return { wHIVE: deploy('HIVE'), wHBD: deploy('HBD') }
})
