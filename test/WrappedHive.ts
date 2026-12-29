import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { network } from 'hardhat'
import {
  getAddress,
  hashTypedData,
  type Hex,
  keccak256,
  pad,
  parseSignature,
  serializeSignature,
  stringToHex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import WrappedHiveModule from '../ignition/modules/WrappedHive.js'

// Base is a chain of the OP type
const { ignition, networkHelpers, viem } = await network.create({
  chainType: 'op',
})
const { revertWithCustomError } = viem.assertions
const publicClient = await viem.getPublicClient()
const chainId = await publicClient.getChainId()
const [user, other] = (await viem.getWalletClients()).map((w) => w.account)
const operators = ['alice', 'bob', 'carol', 'dave', 'eve'].map(
  (username, i) => ({
    username,
    account: privateKeyToAccount(`0x${String(i + 1).padStart(64, '0')}`),
  })
)
const TRX = 'ab'.repeat(20)
/** Of the mints, a month from now */
const END = BigInt(await networkHelpers.time.latest()) + 30n * 86400n

type Value = [type: string, value: unknown]
type Method =
  'addSigner' | 'removeSigner' | 'updateMultisigThreshold' | 'pause' | 'unpause'

/** The names of the values in every message */
const NAMES = {
  wrap: ['recipient', 'amount', 'trxId', 'opInTrx', 'deadline'],
  addSigner: ['addr', 'username', 'startedAt'],
  removeSigner: ['username', 'startedAt'],
  updateMultisigThreshold: ['newThreshold', 'startedAt'],
  pause: ['startedAt'],
  unpause: ['startedAt'],
}

/** What the operators sign, the same as hash() in BaseService.ts of hive-bridge */
const hash = (
  domain: { verifyingContract: Hex; chainId: number; name?: string },
  method: keyof typeof NAMES,
  ...values: Value[]
) => {
  const primaryType = method[0].toUpperCase() + method.slice(1)
  const fields = NAMES[method].map((name, i) => ({
    name,
    type: values[i][0],
    value: values[i][1],
  }))
  return hashTypedData({
    domain: { name: 'Wrapped HIVE', version: '1', ...domain },
    types: { [primaryType]: fields },
    primaryType,
    message: Object.fromEntries(fields.map(({ name, value }) => [name, value])),
  })
}
const sign = (hash: Hex, signers: number[]) =>
  Promise.all(signers.map((i) => operators[i].account.sign({ hash })))

/** @param signers alice is 0, bob is 1, ... */
const signWrap = (
  contract: Hex,
  amount: bigint,
  signers: number[],
  { to = user.address, trx = TRX, op = 0, end = END, chain = chainId } = {}
) =>
  sign(
    hash(
      { verifyingContract: contract, chainId: chain },
      'wrap',
      ['address', to],
      ['uint256', amount],
      ['string', trx],
      ['uint32', op],
      ['uint256', end]
    ),
    signers
  )

/** The latest start which the contract accepts in the next block */
const now = async () => BigInt(await networkHelpers.time.latest()) + 1n
/** Started now and signed by alice and bob when nothing else is given */
const signed = async (
  { address }: { address: Hex },
  method: Method,
  args: Value[] = [],
  signers = [0, 1],
  startedAt?: bigint
) => {
  startedAt ??= await now()
  const start: Value = ['uint256', startedAt]
  const domain = { verifyingContract: address, chainId }
  const message = hash(domain, method, ...args, start)
  return { startedAt, signatures: await sign(message, signers) }
}
const propose = async (
  contract: any,
  method: Method,
  args: Value[] = [],
  ...rest: [signers?: number[], startedAt?: bigint]
): Promise<Hex> => {
  const { startedAt, signatures } = await signed(
    contract,
    method,
    args,
    ...rest
  )
  const values = args.map(([, value]) => value)
  return contract.write[method]([...values, startedAt, signatures])
}
const keyOf = (i: number): Value => ['address', operators[i].account.address]
const nameOf = (i: number): Value => ['string', operators[i].username]
const add = (i: number) => [keyOf(i), nameOf(i)]
const remove = (i: number) => [nameOf(i)]

const toSigners = (...signers: number[]) =>
  signers
    .map((i) => operators[i])
    .map(({ username, account }) => ({ username, addr: account.address }))
/** alice, bob and carol, and two of them are enough */
const deploy = (signers = toSigners(0, 1, 2), threshold = 2) =>
  viem.deployContract('WrappedHive', [
    'Wrapped HIVE',
    'wHIVE',
    signers,
    threshold,
  ])
const deployWithTokens = async (amount: bigint) => {
  const contract = await deploy()
  const signatures = await signWrap(contract.address, amount, [0, 1])
  await contract.write.wrap([user.address, amount, TRX, 0, END, signatures])
  return contract
}

describe('WrappedHive', () => {
  it('is deployed for both tokens with all the operators', async () => {
    const signers = toSigners(0, 1, 2)
    const parameters = { WrappedHive: { signers, threshold: 2 } }
    const tokens = await ignition.deploy(WrappedHiveModule, { parameters })
    for (const [symbol, name] of [
      ['wHIVE', 'Wrapped HIVE'],
      ['wHBD', 'Wrapped HBD'],
    ] as const) {
      const { read } = tokens[symbol]
      assert.equal(await read.symbol(), symbol)
      assert.equal(await read.name(), name)
      assert.equal(await read.decimals(), 3)
      assert.equal(await read.multisigThreshold(), 2)
      assert.deepEqual(await read.getAllSigners(), signers)
    }
    await assert.rejects(ignition.deploy(WrappedHiveModule), /signers/)
  })

  it('is not deployed with signers or a threshold which can not work', async () => {
    const [alice, bob] = toSigners(0, 1)
    await assert.rejects(deploy([alice, bob], 0), /InvalidThreshold/)
    await assert.rejects(deploy([alice, bob], 3), /InvalidThreshold/)
    await assert.rejects(deploy([], 0), /InvalidThreshold/)
    const renamed = { ...alice, username: 'other' }
    await assert.rejects(deploy([alice, renamed], 1), /SignerAlreadyExists/)
    const [carol] = toSigners(2)
    const secondKey = { ...carol, username: 'alice' }
    const signers = [alice, bob, secondKey]
    await assert.rejects(deploy(signers, 2), /SignerAlreadyExists/)
    const unnamed = { ...bob, username: '' }
    await assert.rejects(deploy([alice, unnamed], 1), /InvalidUsername/)
  })

  it('mints only with the signatures of enough different signers', async () => {
    const contract = await deploy()
    const { address, read, write } = contract
    for (const signers of [[], [0], [0, 0], [0, 3], [3, 0, 0, 3]]) {
      const signatures = await signWrap(address, 5000n, signers)
      await revertWithCustomError(
        write.wrap([user.address, 5000n, TRX, 0, END, signatures]),
        contract,
        'NotEnoughSignatures'
      )
    }
    const strict = await deploy(undefined, 3)
    const twice = await signWrap(strict.address, 5000n, [0, 1, 1, 0])
    await revertWithCustomError(
      strict.write.wrap([user.address, 5000n, TRX, 0, END, twice]),
      strict,
      'NotEnoughSignatures'
    )
    const signatures = await signWrap(address, 5000n, [2, 0])
    await viem.assertions.emitWithArgs(
      write.wrap([user.address, 5000n, TRX, 0, END, signatures], {
        account: other,
      }),
      contract,
      'Wrap',
      [getAddress(user.address), 5000n, TRX, 0]
    )
    assert.equal(await read.balanceOf([user.address]), 5000n)
    assert.equal(await read.hasMinted([TRX, 0]), true)
  })

  it('skips the signatures which do not count', async () => {
    const contract = await deploy()
    const { write } = contract
    const [alice, bob, dave] = await signWrap(
      contract.address,
      5000n,
      [0, 1, 3]
    )
    const { r, s, yParity } = parseSignature(bob)
    const N =
      0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
    const other = pad(`0x${(N - BigInt(s)).toString(16)}`)
    // The second form of the same signature
    const highS = serializeSignature({ r, s: other, yParity: 1 - yParity })
    const bad: Hex[] = [
      '0x',
      `0x${'00'.repeat(65)}`,
      bob.slice(0, -2) as Hex,
      `${bob}00`,
      highS,
      dave,
      alice,
    ]
    for (const signature of bad) {
      await revertWithCustomError(
        write.wrap([user.address, 5000n, TRX, 0, END, [alice, signature]]),
        contract,
        'NotEnoughSignatures'
      )
    }
    await write.wrap([user.address, 5000n, TRX, 0, END, [...bad, bob]])
  })

  it('mints only what was signed, and only once', async () => {
    const contract = await deploy()
    const { address, read, write } = contract
    const signatures = await signWrap(address, 5000n, [0, 1])
    const refuses = (
      args: Parameters<typeof write.wrap>[0],
      error: 'NotEnoughSignatures' | 'AlreadyMinted' = 'NotEnoughSignatures'
    ) =>
      revertWithCustomError(
        write.wrap(args, { account: other }),
        contract,
        error
      )
    await refuses([user.address, 5001n, TRX, 0, END, signatures])
    await refuses([user.address, 5000n, 'cd'.repeat(20), 0, END, signatures])
    await refuses([user.address, 5000n, TRX, 1, END, signatures])
    await refuses([user.address, 5000n, TRX, 0, END + 1n, signatures])
    await refuses([other.address, 5000n, TRX, 0, END, signatures])
    // Signed for another contract or another chain
    const elsewhere = (await deploy()).address
    const options = { chain: chainId + 1 }
    for (const bad of [
      await signWrap(elsewhere, 5000n, [0, 1]),
      await signWrap(address, 5000n, [0, 1], options),
    ]) {
      await refuses([user.address, 5000n, TRX, 0, END, bad])
    }
    // Anyone can send it, and the tokens still go to the recipient
    await write.wrap([user.address, 5000n, TRX, 0, END, signatures], {
      account: other,
    })
    assert.equal(await read.balanceOf([user.address]), 5000n)
    assert.equal(await read.totalSupply(), 5000n)
    await refuses(
      [user.address, 5000n, TRX, 0, END, signatures],
      'AlreadyMinted'
    )
    // Found out before the signatures, which cost the most gas
    await refuses([user.address, 5000n, TRX, 0, END, []], 'AlreadyMinted')
    // Another deposit in the same transaction
    const second = await signWrap(address, 5000n, [0, 1], { op: 1 })
    await write.wrap([user.address, 5000n, TRX, 1, END, second])
    await refuses([user.address, 5000n, TRX, 1, END, second], 'AlreadyMinted')
  })

  it('mints until the deadline', async () => {
    const contract = await deploy()
    const { address, write } = contract
    const { time } = networkHelpers
    const end = (await now()) + 100n
    const [first, second] = [
      await signWrap(address, 5000n, [0, 1], { end }),
      await signWrap(address, 5000n, [0, 1], { end, op: 1 }),
    ]
    await time.setNextBlockTimestamp(end)
    await write.wrap([user.address, 5000n, TRX, 0, end, first])
    await time.setNextBlockTimestamp(end + 1n)
    await revertWithCustomError(
      write.wrap([user.address, 5000n, TRX, 1, end, second]),
      contract,
      'DepositExpired'
    )
  })

  it('burns the tokens of the sender for a payout on Hive', async () => {
    const contract = await deployWithTokens(5000n)
    const { read, write } = contract
    const refuses = (
      amount: bigint,
      username: string,
      error: 'AmountTooLow' | 'InvalidUsername' | 'ERC20InsufficientBalance'
    ) =>
      revertWithCustomError(write.unwrap([amount, username]), contract, error)
    await refuses(999n, 'alice', 'AmountTooLow')
    await refuses(5001n, 'alice', 'ERC20InsufficientBalance')
    await refuses(5000n, '', 'InvalidUsername')
    await refuses(5000n, 'a'.repeat(513), 'InvalidUsername')
    await write.unwrap([1000n, 'a'.repeat(512)])
    await viem.assertions.emitWithArgs(
      write.unwrap([1000n, 'alice']),
      contract,
      'Unwrap',
      [1n, getAddress(user.address), 1000n, 'alice']
    )
    assert.equal(await read.totalSupply(), 3000n)
    assert.equal(await read.balanceOf([user.address]), 3000n)
  })

  it('keeps a list of the burns for the nodes', async () => {
    const { read, write } = await deployWithTokens(10000n)
    await write.transfer([other.address, 5000n])
    const MAX = 2n ** 256n - 1n
    assert.equal(await read.burnCount(), 0n)
    assert.deepEqual(await read.getBurns([0n, MAX]), [])
    const start = await now()
    const burns = ['alice', 'b'.repeat(512), 'carol'].map((username, i) => ({
      messenger: getAddress((i === 1 ? other : user).address),
      time: start + 10n * BigInt(i),
      amount: 1000n + BigInt(i),
      username,
    }))
    for (const { messenger, time, amount, username } of burns) {
      await networkHelpers.time.setNextBlockTimestamp(time)
      await write.unwrap([amount, username], { account: messenger })
    }
    assert.equal(await read.burnCount(), 3n)
    for (const [from, limit, expected] of [
      [0n, 3n, burns],
      [0n, 2n, burns.slice(0, 2)],
      [1n, 1n, burns.slice(1, 2)],
      [0n, 0n, []],
      // At the end, after it and far behind it
      [2n, 2n, burns.slice(2)],
      [3n, 1n, []],
      [4n, 1n, []],
      [MAX, MAX, []],
      [1n, MAX, burns.slice(1)],
    ] as const) {
      assert.deepEqual(await read.getBurns([from, limit]), expected)
    }
  })

  it('moves no tokens during a pause', async () => {
    const contract = await deployWithTokens(6000n)
    const { address, read, write } = contract
    await write.unwrap([1000n, 'alice'])
    await propose(contract, 'pause')
    const more = await signWrap(address, 5000n, [0, 1], { op: 1 })
    for (const call of [
      () => write.wrap([user.address, 5000n, TRX, 1, END, more]),
      () => write.unwrap([5000n, 'alice']),
      () => write.transfer([other.address, 1n]),
    ]) {
      await revertWithCustomError(call(), contract, 'EnforcedPause')
    }
    // The nodes still read the burns
    assert.equal(await read.burnCount(), 1n)
    assert.equal((await read.getBurns([0n, 1n])).length, 1)
    await propose(contract, 'unpause')
    await write.wrap([user.address, 5000n, TRX, 1, END, more])
    await write.transfer([other.address, 1n])
  })

  it('changes only what was signed, and only once', async () => {
    const contract: any = await deploy()
    const threshold: Value[] = [['uint8', 3]]
    const actions: [Method, Value[], other?: Value[]][] = [
      ['addSigner', add(3), [keyOf(3), nameOf(4)]],
      ['addSigner', add(4), [keyOf(3), nameOf(4)]],
      ['removeSigner', remove(3), remove(2)],
      ['updateMultisigThreshold', threshold, [['uint8', 1]]],
      ['pause', []],
      ['unpause', []],
    ]
    for (const [method, args, other] of actions) {
      await networkHelpers.time.increase(10)
      // The change of the threshold makes it three
      const signers = [0, 1, 2]
      const refuses = (
        call: Promise<Hex>,
        error: 'NotEnoughSignatures' | 'InvalidProposalTime'
      ) => revertWithCustomError(call, contract, error)
      const { startedAt, signatures } = await signed(
        contract,
        method,
        args,
        signers
      )
      const send = (values: Value[], time = startedAt, by = signatures) =>
        contract.write[method]([...values.map(([, v]) => v), time, by])
      if (other) await refuses(send(other), 'NotEnoughSignatures')
      await refuses(send(args, startedAt - 1n), 'NotEnoughSignatures')
      const [one] = signatures
      if (method !== 'pause') {
        await refuses(send(args, startedAt, [one, one]), 'NotEnoughSignatures')
      }
      await send(args)
      if (method === 'removeSigner') {
        await revertWithCustomError(send(args), contract, 'SignerDoesNotExist')
      } else {
        await refuses(send(args), 'InvalidProposalTime')
      }
    }
    // The signatures of a pause can't end it, and the other way round
    await propose(contract, 'pause', [], [0, 1, 2])
    const { startedAt, signatures } = await signed(
      contract,
      'pause',
      [],
      [0, 1, 2]
    )
    await revertWithCustomError(
      contract.write.unpause([startedAt, signatures]),
      contract,
      'NotEnoughSignatures'
    )
  })

  it('accepts a proposal for a day after its start', async () => {
    const contract = await deploy()
    const { time } = networkHelpers
    const pause = (startedAt: bigint) =>
      propose(contract, 'pause', [], [0, 1], startedAt)
    const refuses = (startedAt: bigint) =>
      revertWithCustomError(pause(startedAt), contract, 'InvalidProposalTime')
    // One from the future would block all the later ones
    const soon = (await now()) + 10n
    await time.setNextBlockTimestamp(soon)
    await refuses(soon + 1n)
    await refuses(2n ** 256n - 1n)
    const start = await now()
    await time.setNextBlockTimestamp(start + 86401n)
    await refuses(start)
    const next = await now()
    await time.setNextBlockTimestamp(next + 86400n)
    await pause(next)
  })

  it('refuses a proposal only after a newer one about the same subject', async () => {
    const contract = await deploy()
    const start = await now()
    await networkHelpers.time.increase(60)
    const at = (seconds: number, method: Method, args?: Value[]) =>
      propose(contract, method, args, [0, 1], start + BigInt(seconds))
    const refuses = (call: Promise<Hex>) =>
      revertWithCustomError(call, contract, 'InvalidProposalTime')
    const threshold: Value[] = [['uint8', 2]]
    // Nobody can stop one by sending another first, also when they started together
    await at(9, 'addSigner', add(4))
    await at(5, 'addSigner', add(3))
    await at(5, 'updateMultisigThreshold', threshold)
    await at(5, 'pause')
    await at(5, 'removeSigner', remove(2))
    // Two unpauses were signed. The rest of them can't end the next pause
    await at(6, 'unpause')
    await at(7, 'pause')
    // A new danger during the pause
    await at(8, 'pause')
    await refuses(at(7, 'unpause'))
    await refuses(at(8, 'unpause'))
    await at(9, 'unpause')
    // A removed signer can't come back with what was signed before
    await at(6, 'removeSigner', remove(3))
    await refuses(at(6, 'addSigner', add(3)))
    await at(7, 'addSigner', add(3))
    await refuses(at(4, 'updateMultisigThreshold', threshold))
    // The nodes read it for the same decision
    const { lastProposal } = contract.read
    for (const [subject, seconds] of [
      [keccak256(stringToHex('dave')), 7n],
      [stringToHex('pause', { size: 32 }), 9n],
      [stringToHex('threshold', { size: 32 }), 5n],
    ] as const) {
      assert.equal(await lastProposal([subject]), start + seconds)
    }
  })

  it('lets one signer pause, but not keep it paused', async () => {
    const contract = await deploy()
    const start = await now()
    await networkHelpers.time.increase(60)
    const at = (
      seconds: number,
      method: Method,
      by: number[],
      args?: Value[]
    ) => propose(contract, method, args, by, start + BigInt(seconds))
    const refuses = (call: Promise<Hex>, error: string) =>
      revertWithCustomError(call, contract, error as any)
    await refuses(at(1, 'pause', []), 'NotEnoughSignatures')
    await refuses(at(1, 'pause', [3]), 'NotEnoughSignatures')
    // Carol is the bad one
    await at(1, 'pause', [2])
    await refuses(at(2, 'unpause', [2]), 'NotEnoughSignatures')
    // She can stop the open votes for the end, but not the one for her removal
    await at(9, 'pause', [2])
    await refuses(at(8, 'unpause', [0, 1]), 'InvalidProposalTime')
    await at(2, 'removeSigner', [0, 1], remove(2))
    await refuses(at(11, 'pause', [2]), 'NotEnoughSignatures')
    await at(10, 'unpause', [0, 1])
    await refuses(at(11, 'pause', [2]), 'NotEnoughSignatures')
  })

  it('counts only the current signers', async () => {
    const contract = await deploy()
    const { address, write } = contract
    await propose(contract, 'addSigner', add(3))
    // Alice can't sign for it, because the others must be enough without her
    await revertWithCustomError(
      propose(contract, 'removeSigner', remove(0), [0, 1]),
      contract,
      'NotEnoughSignatures'
    )
    await propose(contract, 'removeSigner', remove(0), [1, 3])
    assert.deepEqual(
      (await contract.read.getAllSigners()).toSorted((a, b) =>
        a.username.localeCompare(b.username)
      ),
      toSigners(1, 2, 3)
    )
    const old = await signWrap(address, 5000n, [0, 1])
    await revertWithCustomError(
      write.wrap([user.address, 5000n, TRX, 0, END, old]),
      contract,
      'NotEnoughSignatures'
    )
    await write.wrap([
      user.address,
      5000n,
      TRX,
      0,
      END,
      await signWrap(address, 5000n, [3, 1]),
    ])
  })

  it('replaces the key of an operator in one step', async () => {
    const contract = await deploy()
    const { address, read, write } = contract
    const start = await now()
    await networkHelpers.time.increase(60)
    const at = (seconds: number, key: number, by: number[]) =>
      propose(
        contract,
        'addSigner',
        [keyOf(key), nameOf(1)],
        by,
        start + BigInt(seconds)
      )
    await revertWithCustomError(at(5, 3, [1]), contract, 'NotEnoughSignatures')
    // Carol has lost her key, so this needs the old one of bob
    await at(5, 3, [0, 1])
    const events = await publicClient.getContractEvents({
      address,
      abi: contract.abi,
    })
    assert.deepEqual(
      events.map(({ eventName, args }) => [eventName, args]),
      [
        ['SignerRemoved', { signer: keyOf(1)[1], username: 'bob' }],
        ['SignerAdded', { signer: keyOf(3)[1], username: 'bob' }],
      ]
    )
    assert.deepEqual(
      (await read.getAllSigners()).map((s) => s.username).sort(),
      ['alice', 'bob', 'carol']
    )
    const both = await signWrap(address, 5000n, [1, 3])
    await revertWithCustomError(
      write.wrap([user.address, 5000n, TRX, 0, END, both]),
      contract,
      'NotEnoughSignatures'
    )
    const good = await signWrap(address, 5000n, [3, 0])
    await write.wrap([user.address, 5000n, TRX, 0, END, good])
    // A vote from before can't bring the old key back
    await revertWithCustomError(
      at(4, 1, [0, 3]),
      contract,
      'InvalidProposalTime'
    )
    // Removed is who has the name now
    await propose(contract, 'removeSigner', remove(1), [0, 2])
    assert.deepEqual(
      (await read.getAllSigners()).map((s) => s.username).sort(),
      ['alice', 'carol']
    )
  })

  it('can make bad signatures useless before the end of a pause', async () => {
    const contract = await deploy()
    const { address, write } = contract
    // Someone has the keys of bob and carol
    const forged = await signWrap(address, 10n ** 12n, [1, 2])
    await propose(contract, 'pause')
    // Bob gets a new key, and carol leaves
    await propose(contract, 'addSigner', [keyOf(3), nameOf(1)])
    await propose(contract, 'removeSigner', remove(2), [0, 3])
    await propose(contract, 'updateMultisigThreshold', [['uint8', 1]], [0, 3])
    await propose(contract, 'updateMultisigThreshold', [['uint8', 2]], [0, 3])
    await propose(contract, 'unpause', [], [0, 3])
    await revertWithCustomError(
      write.wrap([user.address, 10n ** 12n, TRX, 0, END, forged]),
      contract,
      'NotEnoughSignatures'
    )
  })

  it('refuses signers and thresholds which can not work', async () => {
    const contract = await deploy()
    const zero: Hex = `0x${'0'.repeat(40)}`
    const username = (name: string): Value[] => [keyOf(3), ['string', name]]
    const threshold = (value: number): Value[] => [['uint8', value]]
    for (const [method, args, error] of [
      ['addSigner', add(2), 'SignerAlreadyExists'],
      // Bob can't get the key of carol, so they can't swap them directly
      ['addSigner', [keyOf(2), nameOf(1)], 'SignerAlreadyExists'],
      ['addSigner', username('ab'), 'InvalidUsername'],
      ['addSigner', username('a'.repeat(17)), 'InvalidUsername'],
      ['addSigner', [['address', zero], nameOf(3)], 'MustBeNonZero'],
      ['removeSigner', remove(3), 'SignerDoesNotExist'],
      ['updateMultisigThreshold', threshold(0), 'InvalidThreshold'],
      ['updateMultisigThreshold', threshold(4), 'NotEnoughSignatures'],
      // Only two signed, so three could be too many after this
      ['updateMultisigThreshold', threshold(3), 'NotEnoughSignatures'],
    ] as const) {
      const call = propose(contract, method, args as Value[])
      await revertWithCustomError(call, contract, error)
    }
    // Also a lower one needs all the signatures of today
    await revertWithCustomError(
      propose(contract, 'updateMultisigThreshold', threshold(1), [0]),
      contract,
      'NotEnoughSignatures'
    )
    // The shortest and the longest name
    const names: Value[] = [['string', 'zoe'], ['string', 'e'.repeat(16)]]
    await propose(contract, 'addSigner', [keyOf(3), names[0]])
    await propose(contract, 'addSigner', [keyOf(4), names[1]])
    for (const name of [nameOf(2), ...names])
      await propose(contract, 'removeSigner', [name])
    // The threshold needs both
    await revertWithCustomError(
      propose(contract, 'removeSigner', remove(1)),
      contract,
      'NotEnoughSignatures'
    )
  })

  it('has the same messages as the nodes', () => {
    // The same ones are in tests/bytes.test.ts of hive-bridge
    const domain = {
      name: 'Wrapped HBD',
      verifyingContract: '0x88A8BFef536594416dE82A75e6E9be7c27dF39d8',
      chainId: 84532,
    } as const
    const address: Value = ['address', `0x${'11'.repeat(20)}`]
    const start: Value = ['uint256', 7]
    assert.deepEqual(
      [
        hash(
          domain,
          'wrap',
          address,
          ['uint256', 16001],
          ['string', TRX],
          ['uint32', 3],
          ['uint256', 7]
        ),
        hash(domain, 'addSigner', address, ['string', 'alice'], start),
        hash(domain, 'removeSigner', ['string', 'alice'], start),
        hash(domain, 'updateMultisigThreshold', ['uint8', 3], start),
        hash(domain, 'pause', start),
        hash(domain, 'unpause', start),
      ],
      [
        '0xf190a4143cac781f047a4a6123f690eff59da271e7e2347543ad4b61a0c2417e',
        '0x969efae1b472971bda0cdc1ba2e9cbdf485b5aebf37a9d0c026feecb9fab4e29',
        '0xe775a71f230653b2a2c4617250c6ba5ca3e99cffaea66e7628c092b7323d3752',
        '0x11ed4088352ebe09952341287b408ab7f0bb7829f25b87eeb8387c9cfdeabc8d',
        '0x210505ca9fac5c4d33ce8289822d0d91e2fbd07223bb1cfda9012a180d5ac667',
        '0x28f2d2c2bd96c2611ff07b51dc6cc7f75f92d9d9dbcc0dc05721db4ad06be90e',
      ]
    )
  })
})
