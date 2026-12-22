const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  console.log(`Deploying Flashswap on network "${hre.network.name}" with account: ${deployer.address}`);

  const Flashswap = await hre.ethers.getContractFactory("Flashswap");
  const flashswap = await Flashswap.deploy();
  await flashswap.waitForDeployment();

  const address = await flashswap.getAddress();
  const owner = await flashswap.owner();

  console.log(`Flashswap deployed to: ${address}`);
  console.log(`Contract owner:        ${owner}`);

  // Sync the compiled ABI into bot/abis/flashswapv2.json so the watcher always matches
  const artifact = await hre.artifacts.readArtifact("Flashswap");
  const abiPath = path.resolve(__dirname, "../bot/abis/flashswapv2.json");
  fs.mkdirSync(path.dirname(abiPath), { recursive: true });
  fs.writeFileSync(abiPath, JSON.stringify(artifact.abi, null, 2) + "\n");
  console.log(`Synced ABI to:         ${abiPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
