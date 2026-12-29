import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem'
import { configVariable, defineConfig } from 'hardhat/config'

const solc = {
  version: '0.8.30',
  settings: { optimizer: { enabled: true, runs: 200 } },
}

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  // Ignition deploys with "production". Without it here Hardhat uses its own settings for
  // that, and the tests would run other code than we deploy
  solidity: { profiles: { default: solc, production: solc } },
  verify: { etherscan: { apiKey: configVariable('ETHERSCAN_API_KEY') } },
  networks: {
    sepolia: {
      type: 'http',
      chainType: 'l1',
      url: configVariable('SEPOLIA_RPC_URL'),
      accounts: [configVariable('SEPOLIA_PRIVATE_KEY')],
    },
    mainnet: {
      type: 'http',
      chainType: 'l1',
      url: configVariable('MAINNET_RPC_URL'),
      accounts: [configVariable('MAINNET_PRIVATE_KEY')],
    },
  },
})
