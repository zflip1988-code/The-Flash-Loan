// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./interfaces/IUniswapV2Router02.sol";
import "./interfaces/IUniswapV2Pair.sol";
import "./interfaces/IUniswapV2Factory.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title Flashswap
 * @notice Minimal, gas-optimized UniswapV2-compatible flash swap arbitrage contract
 *         modeled on https://github.com/Haehnchen/uniswap-arbitrage-flash-swap
 *         and upgraded to Solidity 0.8.20 with callback authentication & SafeERC20.
 *
 * Error codes (matching reference conventions):
 *   e00: out of block (block.number > _maxBlockNumber)
 *   e01: no profit (check() returned <= 0)
 *   e10: requested pair is not available
 *   e11: token0 / token1 does not exist
 *   e12: source / target router empty
 *   e13: callback did not receive enough tokens for buyback + profit
 *   e16: unauthorized callback caller (msg.sender != expected pair)
 *   e17: invalid callback initiator (_sender != address(this))
 *   e18: reentrant call
 *   e19: caller is not owner
 *   e20: invalid owner address
 */
contract Flashswap {
    using SafeERC20 for IERC20;

    address public owner;
    address private _expectedPair;
    bool private _locked;

    event FlashSwapExecuted(
        address indexed tokenBorrow,
        address indexed tokenPay,
        uint256 amountBorrowed,
        uint256 amountRepaid,
        uint256 profit
    );

    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "e19");
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    /**
     * @notice Initiates an atomic flash swap arbitrage between two UniswapV2-compatible DEXes.
     * @param _maxBlockNumber Last block number in which this tx is valid (aborts stale txs early).
     * @param _tokenBorrow    Token borrowed from the source pair and sold on _targetRouter.
     * @param _amountTokenPay Nominal input size in _tokenPay units used to quote borrow size.
     * @param _tokenPay       Token repaid to the source pair and received as profit by owner.
     * @param _sourceRouter   Router of the DEX whose pair lends _tokenBorrow.
     * @param _targetRouter   Router of the DEX where _tokenBorrow is sold back for _tokenPay.
     * @param _sourceFactory  Factory of the source DEX used to resolve the lending pair.
     */
    function start(
        uint256 _maxBlockNumber,
        address _tokenBorrow,
        uint256 _amountTokenPay,
        address _tokenPay,
        address _sourceRouter,
        address _targetRouter,
        address _sourceFactory
    ) external {
        require(block.number <= _maxBlockNumber, "e00");
        require(!_locked, "e18");
        _locked = true;

        // Recheck on-chain for early abort to minimize gas on stale opportunities
        (int256 profit, uint256 _tokenBorrowAmount) = check(
            _tokenBorrow,
            _amountTokenPay,
            _tokenPay,
            _sourceRouter,
            _targetRouter
        );
        require(profit > 0, "e01");

        address pairAddress = IUniswapV2Factory(_sourceFactory).getPair(_tokenBorrow, _tokenPay);
        require(pairAddress != address(0), "e10");

        address token0 = IUniswapV2Pair(pairAddress).token0();
        address token1 = IUniswapV2Pair(pairAddress).token1();
        require(token0 != address(0) && token1 != address(0), "e11");

        _expectedPair = pairAddress;

        IUniswapV2Pair(pairAddress).swap(
            _tokenBorrow == token0 ? _tokenBorrowAmount : 0,
            _tokenBorrow == token1 ? _tokenBorrowAmount : 0,
            address(this),
            abi.encode(_sourceRouter, _targetRouter)
        );

        _expectedPair = address(0);
        _locked = false;
    }

    /**
     * @notice On-chain view helper used by the off-chain watcher to check spread & borrow size.
     * @return profit            Signed expected profit (or loss) in _tokenPay smallest units.
     * @return tokenBorrowAmount Amount of _tokenBorrow quoted for _amountTokenPay on _sourceRouter.
     */
    function check(
        address _tokenBorrow,
        uint256 _amountTokenPay,
        address _tokenPay,
        address _sourceRouter,
        address _targetRouter
    ) public view returns (int256 profit, uint256 tokenBorrowAmount) {
        address[] memory path1 = new address[](2);
        address[] memory path2 = new address[](2);
        path1[0] = path2[1] = _tokenPay;
        path1[1] = path2[0] = _tokenBorrow;

        uint256 amountOut = IUniswapV2Router02(_sourceRouter).getAmountsOut(_amountTokenPay, path1)[1];
        uint256 amountRepay = IUniswapV2Router02(_targetRouter).getAmountsOut(amountOut, path2)[1];

        if (amountRepay >= _amountTokenPay) {
            profit = int256(amountRepay - _amountTokenPay);
        } else {
            profit = -int256(_amountTokenPay - amountRepay);
        }
        tokenBorrowAmount = amountOut;
    }

    /**
     * @dev Shared internal callback invoked by every DEX-specific flash swap hook.
     */
    function execute(
        address _sender,
        uint256 _amount0,
        uint256 _amount1,
        bytes calldata _data
    ) internal {
        require(msg.sender == _expectedPair && _expectedPair != address(0), "e16");
        require(_sender == address(this), "e17");
        _expectedPair = address(0);

        uint256 amountToken = _amount0 == 0 ? _amount1 : _amount0;

        IUniswapV2Pair iUniswapV2Pair = IUniswapV2Pair(msg.sender);
        address token0 = iUniswapV2Pair.token0();
        address token1 = iUniswapV2Pair.token1();

        address tokenBorrow = _amount0 == 0 ? token1 : token0;
        address tokenPay = _amount0 == 0 ? token0 : token1;

        address[] memory path1 = new address[](2);
        address[] memory path = new address[](2);
        path[0] = path1[1] = tokenBorrow;
        path[1] = path1[0] = tokenPay;

        (address sourceRouter, address targetRouter) = abi.decode(_data, (address, address));
        require(sourceRouter != address(0) && targetRouter != address(0), "e12");

        IERC20 token = IERC20(tokenBorrow);
        token.forceApprove(targetRouter, amountToken);

        // Calculate exact repayment dynamically via sourceRouter (DEX-fee agnostic)
        uint256 amountRequired = IUniswapV2Router02(sourceRouter).getAmountsIn(amountToken, path1)[0];

        // Swap borrowed token on targetRouter for tokenPay
        uint256 amountReceived = IUniswapV2Router02(targetRouter).swapExactTokensForTokens(
            amountToken,
            amountRequired,
            path,
            address(this),
            block.timestamp + 60
        )[1];

        // Require strictly positive net profit after payback
        require(amountReceived > amountRequired, "e13");

        uint256 netProfit = amountReceived - amountRequired;
        IERC20 otherToken = IERC20(tokenPay);
        otherToken.safeTransfer(msg.sender, amountRequired);
        otherToken.safeTransfer(owner, netProfit);

        emit FlashSwapExecuted(tokenBorrow, tokenPay, amountToken, amountRequired, netProfit);
    }

    // -------------------------------------------------------------------------
    // DEX Flash Swap Callbacks (Uniswap V2, QuickSwap, SushiSwap, PancakeSwap, etc.)
    // -------------------------------------------------------------------------

    // Uniswap V2, QuickSwap, SushiSwap, Dfyn, Polycat
    function uniswapV2Call(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // PancakeSwap V2, ApeSwap, Kebab
    function pancakeCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // WaultSwap
    function waultSwapCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // MDEX
    function swapV2Call(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // PantherSwap
    function pantherCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // JetSwap
    function jetswapCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // CafeSwap
    function cafeCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // BiSwap
    function BiswapCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // WardenSwap
    function wardenCall(address _sender, uint256 _amount0, uint256 _amount1, bytes calldata _data) external {
        execute(_sender, _amount0, _amount1, _data);
    }

    // -------------------------------------------------------------------------
    // Owner Management & Emergency Recovery
    // -------------------------------------------------------------------------

    function transferOwnership(address _newOwner) external onlyOwner {
        require(_newOwner != address(0), "e20");
        emit OwnershipTransferred(owner, _newOwner);
        owner = _newOwner;
    }

    function withdrawToken(address _token) external onlyOwner {
        uint256 balance = IERC20(_token).balanceOf(address(this));
        if (balance > 0) {
            IERC20(_token).safeTransfer(owner, balance);
        }
    }

    function withdrawNative() external onlyOwner {
        uint256 balance = address(this).balance;
        if (balance > 0) {
            (bool ok, ) = payable(owner).call{value: balance}("");
            require(ok, "e15");
        }
    }
}
