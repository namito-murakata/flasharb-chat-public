// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IPool {
    function flashLoanSimple(address receiverAddress, address asset, uint256 amount, bytes calldata params, uint16 referralCode) external;
}

interface IUniswapV2Router {
    function swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) external returns (uint[] memory amounts);
}

interface IUniswapV3Router {
    struct ExactInputSingleParams {
        address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

contract FlashArbReceiver {
    address public immutable owner;
    IPool public immutable aavePool;
    address public immutable weth;
    address public immutable usdc;

    constructor(address _aavePool, address _weth, address _usdc) {
        owner = msg.sender;
        aavePool = IPool(_aavePool);
        weth = _weth;
        usdc = _usdc;
    }

    function executeOperation(
        address, uint256 amount, uint256 premium,
        address initiator, bytes calldata params
    ) external returns (bool) {
        require(msg.sender == address(aavePool), "not pool");
        require(initiator == address(this), "not self");

        (address routerBuy, address routerSell, bool v3Buy, bool v3Sell, uint24 feeBuy, uint24 feeSell, uint256 minUsdcOut, uint256 minWethBack) =
            abi.decode(params, (address,address,bool,bool,uint24,uint24,uint256,uint256));

        IERC20(weth).approve(routerBuy, amount);
        uint256 usdcOut;
        if (v3Buy) {
            IUniswapV3Router.ExactInputSingleParams memory p = IUniswapV3Router.ExactInputSingleParams({
                tokenIn: weth, tokenOut: usdc, fee: feeBuy, recipient: address(this),
                deadline: block.timestamp + 60, amountIn: amount, amountOutMinimum: minUsdcOut, sqrtPriceLimitX96: 0
            });
            usdcOut = IUniswapV3Router(routerBuy).exactInputSingle(p);
        } else {
            address[] memory path = new address[](2);
            path[0] = weth; path[1] = usdc;
            uint[] memory amts = IUniswapV2Router(routerBuy).swapExactTokensForTokens(amount, minUsdcOut, path, address(this), block.timestamp + 60);
            usdcOut = amts[1];
        }

        require(usdcOut >= minUsdcOut, "slippage: buy");

        IERC20(usdc).approve(routerSell, usdcOut);
        uint256 wethBack;
        if (v3Sell) {
            IUniswapV3Router.ExactInputSingleParams memory p2 = IUniswapV3Router.ExactInputSingleParams({
                tokenIn: usdc, tokenOut: weth, fee: feeSell, recipient: address(this),
                deadline: block.timestamp + 60, amountIn: usdcOut, amountOutMinimum: minWethBack, sqrtPriceLimitX96: 0
            });
            wethBack = IUniswapV3Router(routerSell).exactInputSingle(p2);
        } else {
            address[] memory path2 = new address[](2);
            path2[0] = usdc; path2[1] = weth;
            uint[] memory amts2 = IUniswapV2Router(routerSell).swapExactTokensForTokens(usdcOut, minWethBack, path2, address(this), block.timestamp + 60);
            wethBack = amts2[1];
        }

        require(wethBack >= minWethBack, "slippage: sell");

        uint256 totalOwed = amount + premium;
        require(wethBack >= totalOwed, "insufficient repayment");
        IERC20(weth).approve(address(aavePool), totalOwed);
        return true;
    }

    function flashArb(uint256 amount, bytes calldata params) external {
        require(msg.sender == owner, "not owner");
        aavePool.flashLoanSimple(address(this), weth, amount, params, 0);
    }

    function withdraw(address token) external {
        require(msg.sender == owner, "not owner");
        IERC20(token).transfer(owner, IERC20(token).balanceOf(address(this)));
    }

    function withdrawETH() external {
        require(msg.sender == owner, "not owner");
        (bool ok,) = owner.call{value: address(this).balance}("");
        require(ok, "eth transfer failed");
    }

    receive() external payable {}
}
