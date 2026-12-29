# hive-bridge-base

`WrappedHive.sol` is the Base side of [hive-bridge](https://github.com/mahdiyari/hive-bridge). It is deployed twice: once for HIVE (wHIVE) and once for HBD (wHBD). Both are ERC-20 tokens with 3 decimals, like on Hive.

- **Wrap:** send HIVE or HBD to the treasury account on Hive with the memo `BASE:<your Base address>`, with the same capital and small letters in the address as your wallet shows. The operators of the bridge sign the deposit, and when there are enough signatures a node mints the tokens for this address. You do nothing on Base and need no ETH there. This can't be undone, so use only the address of a wallet which you control on Base, not one of an exchange or of a multisig which exists only on Ethereum. If no node does it, anyone can send the signatures from the API of a node to `wrap` instead, and the tokens still go to the address in the memo. This is possible for 30 days after the deposit, and a pause doesn't extend this time. After that the operators can [pay it back on Hive](https://github.com/mahdiyari/hive-bridge#paying-a-deposit-back-by-hand).
- **Fee:** the nodes keep 0.3% of every deposit, rounded up to the next 0.001, and only they know this fee: the contract mints the amount which the operators signed.
- **Unwrap:** call `unwrap` with the amount (at least 1.000) and your Hive username. Use your own account, not the one of an exchange, because the payout can't have the memo which an exchange needs. The operators pay it out on Hive when the block is final, after about 20 minutes. The contract keeps a list of all the burns for them (`burnCount` and `getBurns`).
- **Governance:** the operators sign every change of the signers and the threshold, and the end of a pause. For the start of a pause one of them is enough. Anyone can send the signatures to the contract, for one day after the start of the vote. A newer vote about the same operator, the threshold or the pause makes the older ones useless, but only once it is executed in the contract.

What each function needs is described in [the contract](contracts/WrappedHive.sol).

There are two contracts, and every vote is needed on both of them.

If keys are stolen: [pause](https://github.com/mahdiyari/hive-bridge#pausing-in-an-emergency) (the exact steps for both contracts), replace the keys or remove their operators, and start the vote for the end of the pause only after that. Anyone can send a finished vote, also in one transaction with a bad mint. So if there is a new danger during a pause, start another pause and send it to the contract at once. It stops the older votes for the end if it arrives before them. Never add a stolen key again, because its old signatures would count again. The same helps against an operator who pauses without a reason.

Every operator has one key, and a vote to add the operator again [replaces it](https://github.com/mahdiyari/hive-bridge#changing-the-operators-a-key-or-the-threshold) in one step. Until then the old one can still sign, so keep it until the vote is executed on both contracts.

Always keep the threshold below the number of signers. Otherwise one lost key or one bad operator blocks everything for good. The signature of an operator doesn't count for their own removal, and a higher threshold needs as many signatures as it asks for. So start the vote for a higher one only after the new signer is added. If another operator takes the place of one, add them before the removal, and after any other removal add someone soon.

## Development

Node.js 22.13 or newer.

```sh
npm ci
npm run build
npm test
```

## Deployment

The contract can't be changed later, and nobody has special rights on it, also not the account which deploys it.

1. Write all the operators and the threshold to `ignition/parameters.json`. The threshold must be more than half of the operators, but not all of them.

   ```json
   {
     "WrappedHive": {
       "signers": [
         { "username": "alice", "addr": "0x..." },
         { "username": "bob", "addr": "0x..." },
         { "username": "carol", "addr": "0x..." }
       ],
       "threshold": 2
     }
   }
   ```

   The address of an operator belongs to their active key on Hive. It is in `getAllSigners` of a contract where they are a signer already. Otherwise run this in the folder of hive-bridge after `npm ci`, with their public active key from a block explorer of Hive:

   ```sh
   node -p "require('ethers').computeAddress('0x' + Buffer.from(require('hive-tx').PublicKey.from('STM...').key).toString('hex'))"
   ```

2. Deploy both tokens and publish the source on Basescan. `ETHERSCAN_API_KEY` is a key from [etherscan.io](https://etherscan.io/apidashboard), which also works for Basescan. The same command publishes it on Blockscout and Sourcify, which need no key. For Base itself use `base`, `BASE_RPC_URL`, `BASE_PRIVATE_KEY` and `chain-8453`.

   ```sh
   npx hardhat keystore set BASE_SEPOLIA_RPC_URL
   npx hardhat keystore set BASE_SEPOLIA_PRIVATE_KEY
   npx hardhat keystore set ETHERSCAN_API_KEY
   npm test
   npm run deploy -- --network baseSepolia
   npx hardhat ignition verify chain-84532 --network baseSepolia
   ```

   After a lost connection run the same command again, it goes on where it stopped. If it says `HHE10410`, run the `track-tx` command which it shows, and then deploy again. If you changed the parameters, if it still fails, or for new contracts on the same network, add `--deployment-id <new name>` to `deploy`, and use this name for `verify`.

3. Commit `ignition/parameters.json` and `ignition/deployments`.
4. Every operator checks both contracts on Basescan: the source is verified and the same as here, and `name`, `symbol`, `getAllSigners` and `multisigThreshold` are what was agreed. `totalSupply` must be 0.
5. Only then set the addresses in hive-bridge and in the web UI. Base and Base Sepolia need different treasuries on Hive, because the contracts can have the same address on both, and then nobody can tell their payouts apart. If they replace other contracts, do it in [this order](https://github.com/mahdiyari/hive-bridge#replacing-a-contract), otherwise a deposit can be minted on both. A contract which is paused for good also locks the tokens of everyone who still has some. The node of an operator logs a warning if their key is not a signer.

## License

GPL-3.0
