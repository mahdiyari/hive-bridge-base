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
    baseSepolia: {
      type: 'http',
      chainType: 'op',
      url: configVariable('BASE_SEPOLIA_RPC_URL'),
      accounts: [configVariable('BASE_SEPOLIA_PRIVATE_KEY')],
    },
    base: {
      type: 'http',
      chainType: 'op',
      url: configVariable('BASE_RPC_URL'),
      accounts: [configVariable('BASE_PRIVATE_KEY')],
    },
  },
})
