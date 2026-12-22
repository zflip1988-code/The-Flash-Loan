const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("Flashswap (Haehnchen architecture)", function () {
  let owner, attacker;
  let flashswap;
  let tokenPay, tokenBorrow;
  let sourceFactory, sourceRouter, targetRouter, pair;

  const AMOUNT_PAY = ethers.parseEther("100");

  beforeEach(async function () {
    [owner, attacker] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    tokenPay = await MockERC20.deploy("Wrapped BNB", "WBNB");
    tokenBorrow = await MockERC20.deploy("BUSD Token", "BUSD");
    await tokenPay.waitForDeployment();
    await tokenBorrow.waitForDeployment();

    const MockFactory = await ethers.getContractFactory("MockFlashswapFactory");
    sourceFactory = await MockFactory.deploy();
    await sourceFactory.waitForDeployment();

    const MockRouter = await ethers.getContractFactory("MockFlashswapRouter");
    // Source router: 1 tokenPay -> 1.00 tokenBorrow (10000 bps)
    sourceRouter = await MockRouter.deploy(10000);
    // Target router: 1 tokenBorrow -> 1.05 tokenPay (10500 bps) -> +5% gross spread
    targetRouter = await MockRouter.deploy(10500);
    await sourceRouter.waitForDeployment();
    await targetRouter.waitForDeployment();

    await sourceFactory.createPair(
      await tokenBorrow.getAddress(),
      await tokenPay.getAddress(),
      "pancakeCall(address,uint256,uint256,bytes)"
    );
    const pairAddr = await sourceFactory.getPair(
      await tokenBorrow.getAddress(),
      await tokenPay.getAddress()
    );
    pair = await ethers.getContractAt("MockFlashswapPair", pairAddr);

    // Seed pair liquidity so it can lend tokenBorrow
    await tokenBorrow.mint(pairAddr, ethers.parseEther("10000"));
    await tokenPay.mint(pairAddr, ethers.parseEther("10000"));

    const Flashswap = await ethers.getContractFactory("Flashswap");
    flashswap = await Flashswap.deploy();
    await flashswap.waitForDeployment();
  });

  describe("Deployment & Ownership", function () {
    it("sets deployer as owner", async function () {
      expect(await flashswap.owner()).to.equal(owner.address);
    });

    it("transfers ownership and restricts to owner", async function () {
      await expect(
        flashswap.connect(attacker).transferOwnership(attacker.address)
      ).to.be.revertedWith("e19");

      await expect(flashswap.transferOwnership(ethers.ZeroAddress)).to.be.revertedWith("e20");

      await expect(flashswap.transferOwnership(attacker.address))
        .to.emit(flashswap, "OwnershipTransferred")
        .withArgs(owner.address, attacker.address);
      expect(await flashswap.owner()).to.equal(attacker.address);
    });

    it("allows owner to withdraw stranded ERC20 tokens", async function () {
      const amount = ethers.parseEther("5");
      await tokenPay.mint(await flashswap.getAddress(), amount);

      await expect(
        flashswap.connect(attacker).withdrawToken(await tokenPay.getAddress())
      ).to.be.revertedWith("e19");

      const before = await tokenPay.balanceOf(owner.address);
      await flashswap.withdrawToken(await tokenPay.getAddress());
      const after = await tokenPay.balanceOf(owner.address);
      expect(after - before).to.equal(amount);
    });
  });

  describe("check()", function () {
    it("returns positive signed profit and borrow amount when profitable", async function () {
      const [profit, borrowAmt] = await flashswap.check(
        await tokenBorrow.getAddress(),
        AMOUNT_PAY,
        await tokenPay.getAddress(),
        await sourceRouter.getAddress(),
        await targetRouter.getAddress()
      );
      expect(borrowAmt).to.equal(ethers.parseEther("100"));
      expect(profit).to.equal(ethers.parseEther("5"));
    });

    it("returns negative signed profit cleanly without underflow revert when unprofitable", async function () {
      await targetRouter.setRateBps(9800); // -2% spread
      const [profit, borrowAmt] = await flashswap.check(
        await tokenBorrow.getAddress(),
        AMOUNT_PAY,
        await tokenPay.getAddress(),
        await sourceRouter.getAddress(),
        await targetRouter.getAddress()
      );
      expect(borrowAmt).to.equal(ethers.parseEther("100"));
      expect(profit).to.equal(-ethers.parseEther("2"));
    });
  });

  describe("start() & Multi-DEX Callbacks", function () {
    const callbacks = [
      "uniswapV2Call(address,uint256,uint256,bytes)",
      "pancakeCall(address,uint256,uint256,bytes)",
      "waultSwapCall(address,uint256,uint256,bytes)",
      "swapV2Call(address,uint256,uint256,bytes)",
      "pantherCall(address,uint256,uint256,bytes)",
      "jetswapCall(address,uint256,uint256,bytes)",
      "cafeCall(address,uint256,uint256,bytes)",
      "BiswapCall(address,uint256,uint256,bytes)",
      "wardenCall(address,uint256,uint256,bytes)",
    ];

    for (const sig of callbacks) {
      it(`executes profitable flash swap via ${sig.split("(")[0]} and pays owner`, async function () {
        await pair.setCallbackSignature(sig);
        const block = await ethers.provider.getBlockNumber();
        const ownerBefore = await tokenPay.balanceOf(owner.address);
        const pairBefore = await tokenPay.balanceOf(await pair.getAddress());

        const tx = await flashswap.start(
          block + 2,
          await tokenBorrow.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        );

        // amountRequired = 100 * 1.003 = 100.3, amountReceived = 105, profit = 4.7
        const expectedRepaid = ethers.parseEther("100.3");
        const expectedProfit = ethers.parseEther("4.7");

        await expect(tx)
          .to.emit(flashswap, "FlashSwapExecuted")
          .withArgs(
            await tokenBorrow.getAddress(),
            await tokenPay.getAddress(),
            AMOUNT_PAY,
            expectedRepaid,
            expectedProfit
          );

        const ownerAfter = await tokenPay.balanceOf(owner.address);
        const pairAfter = await tokenPay.balanceOf(await pair.getAddress());

        expect(ownerAfter - ownerBefore).to.equal(expectedProfit);
        expect(pairAfter - pairBefore).to.equal(expectedRepaid);
        expect(await tokenPay.balanceOf(await flashswap.getAddress())).to.equal(0n);
      });
    }

    it("reverts with e00 when block number exceeds _maxBlockNumber", async function () {
      const block = await ethers.provider.getBlockNumber();
      await expect(
        flashswap.start(
          block - 1,
          await tokenBorrow.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        )
      ).to.be.revertedWith("e00");
    });

    it("reverts with e01 when check() shows no profit", async function () {
      await targetRouter.setRateBps(9900);
      const block = await ethers.provider.getBlockNumber();
      await expect(
        flashswap.start(
          block + 2,
          await tokenBorrow.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        )
      ).to.be.revertedWith("e01");
    });

    it("reverts with e10 when source factory has no pair", async function () {
      const MockERC20 = await ethers.getContractFactory("MockERC20");
      const unknownToken = await MockERC20.deploy("Unknown", "UNK");
      const block = await ethers.provider.getBlockNumber();
      await expect(
        flashswap.start(
          block + 2,
          await unknownToken.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        )
      ).to.be.revertedWith("e10");
    });

    it("reverts with e13 if swap output equals exact repayment (zero net profit)", async function () {
      // check() passes at 10500 bps, but swap executes at exactly 10030 bps (equal to amountRequired)
      await targetRouter.setSwapRateOverrideBps(10030);
      const block = await ethers.provider.getBlockNumber();
      await expect(
        flashswap.start(
          block + 2,
          await tokenBorrow.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        )
      ).to.be.revertedWith("e13");
    });
  });

  describe("Security Guards", function () {
    it("rejects unauthorized direct calls to callback hooks (e16)", async function () {
      const data = ethers.AbiCoder.defaultAbiCoder().encode(
        ["address", "address"],
        [await sourceRouter.getAddress(), await targetRouter.getAddress()]
      );
      await expect(
        flashswap
          .connect(attacker)
          .pancakeCall(await flashswap.getAddress(), AMOUNT_PAY, 0, data)
      ).to.be.revertedWith("e16");

      await expect(
        flashswap
          .connect(attacker)
          .uniswapV2Call(await flashswap.getAddress(), AMOUNT_PAY, 0, data)
      ).to.be.revertedWith("e16");
    });

    it("rejects spoofed _sender inside callback (e17)", async function () {
      await pair.setSpoofSender(true);
      const block = await ethers.provider.getBlockNumber();
      await expect(
        flashswap.start(
          block + 2,
          await tokenBorrow.getAddress(),
          AMOUNT_PAY,
          await tokenPay.getAddress(),
          await sourceRouter.getAddress(),
          await targetRouter.getAddress(),
          await sourceFactory.getAddress()
        )
      ).to.be.revertedWith("e17");
    });
  });

  describe("Bot Watcher E2E Integration", function () {
    it("bot/watcher.js evaluates and executes a real Flashswap.sol opportunity via flashswapv2 ABI", async function () {
      const { evaluatePair } = require("../bot/watcher");
      const { flashswapv2 } = require("../bot/abis/index");

      const flashswapAddr = await flashswap.getAddress();
      const watcherContract = new ethers.Contract(flashswapAddr, flashswapv2, owner);

      const pairConfig = {
        name: "BUSD/WBNB mockSource>mockTarget",
        tokenBorrow: await tokenBorrow.getAddress(),
        amountTokenPay: 100,
        tokenPay: await tokenPay.getAddress(),
        tokenPayDecimals: 18,
        sourceRouter: await sourceRouter.getAddress(),
        targetRouter: await targetRouter.getAddress(),
        sourceFactory: await sourceFactory.getAddress(),
      };

      const tokenPayAddrLower = (await tokenPay.getAddress()).toLowerCase();
      const block = await ethers.provider.getBlockNumber();
      const ownerBefore = await tokenPay.balanceOf(owner.address);

      const state = {
        admin: owner.address,
        nonce: await ethers.provider.getTransactionCount(owner.address),
        gasPrice: ethers.parseUnits("5", "gwei"),
        prices: { [tokenPayAddrLower]: 600 },
      };

      const txSender = {
        sendTransaction: async (txData) => {
          const tx = await owner.sendTransaction({
            to: txData.to,
            data: txData.data,
            gasLimit: txData.gasLimit,
            gasPrice: txData.gasPrice,
          });
          const receipt = await tx.wait();
          return [{ provider: "hardhat", hash: receipt.hash, ok: receipt.status === 1 }];
        },
      };

      const result = await evaluatePair({
        pair: pairConfig,
        block: { number: block },
        providerName: "hardhat",
        flashswap: watcherContract,
        state,
        config: {
          contractAddress: flashswapAddr,
          dryRun: false,
          minProfitUsd: 0.6,
          gasPriceMultiplier: 1.2212,
          staticGasLimit: 0,
          blockDeadlineOffset: 2,
          maxExecutionWindowMs: 5000,
        },
        transactionSender: txSender,
        nativeTokenAddr: tokenPayAddrLower,
        startMs: performance.now(),
      });

      expect(result.status).to.equal("sent");
      expect(result.results[0].ok).to.equal(true);

      const ownerAfter = await tokenPay.balanceOf(owner.address);
      expect(ownerAfter - ownerBefore).to.equal(ethers.parseEther("4.7"));
    });
  });
});
