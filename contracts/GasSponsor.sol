// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract GasSponsor {
    address public immutable owner;
    constructor() { owner = msg.sender; }
    receive() external payable {}
    function execute(address target, bytes calldata data) external payable {
        require(msg.sender == owner, "not owner");
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        require(ok, "call failed");
    }
    function withdraw() external {
        require(msg.sender == owner, "not owner");
        (bool ok,) = owner.call{value: address(this).balance}("");
        require(ok, "withdraw failed");
    }
}
