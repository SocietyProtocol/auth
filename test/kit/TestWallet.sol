// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// A smallest possible contract wallet: one owner key, EIP-1271, can receive badges.
contract TestWallet {
    address public immutable owner;
    mapping(bytes32 => bool) public approved;

    constructor(address owner_) {
        owner = owner_;
    }

    /// Like a Safe that approved a message on chain: afterwards an empty signature is valid.
    function approve(bytes32 hash) external {
        approved[hash] = true;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        bool ok = sig.length == 0
            ? approved[hash]
            : sig.length == 65 && ecrecover(hash, uint8(sig[64]), bytes32(sig[:32]), bytes32(sig[32:64])) == owner;
        return ok ? this.isValidSignature.selector : bytes4(0xffffffff);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }
}

/// Deploys TestWallets to addresses known in advance, as ERC-6492 needs.
contract TestWalletFactory {
    function addressOf(address owner, uint256 salt) public view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(TestWallet).creationCode, abi.encode(owner)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, code)))));
    }

    function deploy(address owner, uint256 salt) external returns (address wallet) {
        wallet = addressOf(owner, salt);
        if (wallet.code.length == 0) new TestWallet{salt: bytes32(salt)}(owner);
    }
}
