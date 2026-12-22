// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "../MockERC20.sol";

/**
 * @title MockFlashswapPair
 * @notice Configurable UniswapV2-like pair mock that invokes any chosen callback selector
 *         (e.g. uniswapV2Call, pancakeCall, pantherCall, BiswapCall) and verifies repayment.
 */
contract MockFlashswapPair {
    address public token0;
    address public token1;
    string public callbackSignature;
    bool public spoofSender;

    constructor(address _token0, address _token1, string memory _callbackSignature) {
        token0 = _token0;
        token1 = _token1;
        callbackSignature = _callbackSignature;
    }

    function setCallbackSignature(string memory _sig) external {
        callbackSignature = _sig;
    }

    function setSpoofSender(bool _spoof) external {
        spoofSender = _spoof;
    }

    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external {
        uint256 bal0Before = IERC20(token0).balanceOf(address(this));
        uint256 bal1Before = IERC20(token1).balanceOf(address(this));

        if (amount0Out > 0) IERC20(token0).transfer(to, amount0Out);
        if (amount1Out > 0) IERC20(token1).transfer(to, amount1Out);

        if (data.length > 0) {
            address senderArg = spoofSender ? address(0xdead) : msg.sender;
            (bool ok, bytes memory ret) = to.call(
                abi.encodeWithSignature(callbackSignature, senderArg, amount0Out, amount1Out, data)
            );
            if (!ok) {
                if (ret.length > 0) {
                    assembly {
                        revert(add(32, ret), mload(ret))
                    }
                }
                revert("MockFlashswapPair: callback failed");
            }
        }

        // Verify the pair actually received the repayment token
        if (amount0Out > 0) {
            require(IERC20(token1).balanceOf(address(this)) > bal1Before, "MockFlashswapPair: not repaid token1");
        }
        if (amount1Out > 0) {
            require(IERC20(token0).balanceOf(address(this)) > bal0Before, "MockFlashswapPair: not repaid token0");
        }
    }
}

contract MockFlashswapFactory {
    mapping(address => mapping(address => address)) public getPair;

    function createPair(
        address tokenA,
        address tokenB,
        string memory callbackSig
    ) external returns (address pair) {
        (address t0, address t1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockFlashswapPair p = new MockFlashswapPair(t0, t1, callbackSig);
        pair = address(p);
        getPair[t0][t1] = pair;
        getPair[t1][t0] = pair;
    }
}

/**
 * @title MockFlashswapRouter
 * @notice Router mock with configurable numerator/denominator exchange rate (bps)
 *         and optional swap-time slippage override for testing e13 reverts.
 */
contract MockFlashswapRouter {
    // Rate in basis points: amountOut = amountIn * rateBps / 10000
    uint256 public rateBps;
    // Fee in basis points charged on getAmountsIn (default 30 = 0.30%)
    uint256 public feeBps = 30;
    // Optional override applied only inside swapExactTokensForTokens to simulate front-running
    uint256 public swapRateOverrideBps;

    constructor(uint256 _rateBps) {
        rateBps = _rateBps;
    }

    function setRateBps(uint256 _rateBps) external {
        rateBps = _rateBps;
    }

    function setFeeBps(uint256 _feeBps) external {
        feeBps = _feeBps;
    }

    function setSwapRateOverrideBps(uint256 _bps) external {
        swapRateOverrideBps = _bps;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts) {
        require(path.length == 2, "MockRouter: path");
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = (amountIn * rateBps) / 10000;
    }

    function getAmountsIn(uint256 amountOut, address[] calldata path) external view returns (uint256[] memory amounts) {
        require(path.length == 2, "MockRouter: path");
        amounts = new uint256[](2);
        // Inverse of rateBps plus fee
        uint256 baseIn = (amountOut * 10000) / rateBps;
        amounts[0] = (baseIn * (10000 + feeBps)) / 10000;
        amounts[1] = amountOut;
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts) {
        require(block.timestamp <= deadline, "MockRouter: EXPIRED");
        require(path.length == 2, "MockRouter: path");

        IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn);

        uint256 effectiveRate = swapRateOverrideBps > 0 ? swapRateOverrideBps : rateBps;
        uint256 amountOut = (amountIn * effectiveRate) / 10000;
        require(amountOut >= amountOutMin, "MockRouter: INSUFFICIENT_OUTPUT_AMOUNT");

        MockERC20(path[1]).mint(to, amountOut);

        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = amountOut;
    }
}
