// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Test tokens only. Never deployed outside tests and local networks.

contract MockToken {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s, uint8 d) {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 value) external {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external virtual returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external virtual returns (bool) {
        _spend(from, value);
        _move(from, to, value);
        return true;
    }

    function _spend(address from, uint256 value) internal {
        uint256 a = allowance[from][msg.sender];
        require(a >= value, "allowance");
        if (a != type(uint256).max) allowance[from][msg.sender] = a - value;
    }

    function _move(address from, address to, uint256 value) internal virtual {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// Takes 1 % on every transfer: the escrow must refuse it.
contract FeeOnTransferToken is MockToken {
    constructor() MockToken("Fee", "FEE", 18) {}

    function _move(address from, address to, uint256 value) internal override {
        require(balanceOf[from] >= value, "balance");
        uint256 cut = value / 100;
        balanceOf[from] -= value;
        balanceOf[to] += value - cut;
        totalSupply -= cut;
        emit Transfer(from, to, value - cut);
    }
}

/// Returns nothing from transfer and transferFrom, like USDT on Ethereum.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 value) external {
        balanceOf[to] += value;
    }

    function approve(address spender, uint256 value) external {
        allowance[msg.sender][spender] = value;
    }

    function transfer(address to, uint256 value) external {
        require(balanceOf[msg.sender] >= value, "balance");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
    }

    function transferFrom(address from, address to, uint256 value) external {
        require(allowance[from][msg.sender] >= value && balanceOf[from] >= value, "denied");
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }
}

interface IEscrow {
    function claim(bytes32 lockId, bytes32 secret) external;
    function refund(bytes32 lockId) external;
}

/// Tries to re-enter the escrow while being paid.
contract ReentrantToken is MockToken {
    IEscrow public target;
    bytes32 public lockId;
    bytes32 public secret;
    bool public attack;

    constructor() MockToken("Re", "RE", 18) {}

    function arm(IEscrow t, bytes32 id, bytes32 s) external {
        target = t;
        lockId = id;
        secret = s;
        attack = true;
    }

    function _move(address from, address to, uint256 value) internal override {
        super._move(from, to, value);
        if (attack) {
            attack = false;
            target.claim(lockId, secret);
        }
    }
}

/// A stand-in for the sanctions oracle.
contract MockSanctions {
    mapping(address => bool) public isSanctioned;

    function set(address who, bool value) external {
        isSanctioned[who] = value;
    }
}

/// A contract that refuses ETH (or burns all the gas it is given), to test that a claim or refund
/// still completes and the coin is credited.
contract EthRejecter {
    bool public burn;

    function setBurn(bool b) external {
        burn = b;
    }

    function lockNative(address escrow, address recipient, bytes32 hashLock, uint64 expiry) external payable returns (bytes32) {
        return IEscrowNative(escrow).lock{value: msg.value}(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, recipient, msg.value, hashLock, expiry);
    }

    function withdraw(address escrow, address to) external {
        IEscrowNative(escrow).withdrawNativeCredit(to);
    }

    receive() external payable {
        if (burn) {
            while (true) {}
        }
        revert("no ETH");
    }
}

interface IEscrowNative {
    function lock(address token, address recipient, uint256 amount, bytes32 hashLock, uint64 expiry) external payable returns (bytes32);
    function withdrawNativeCredit(address to) external;
}

/// An oracle that cannot answer (reverts): the escrow must refuse new locks, not skip the check.
contract BrokenSanctions {
    bool public broken;

    function setBroken(bool b) external {
        broken = b;
    }

    function isSanctioned(address) external view returns (bool) {
        require(!broken, "down");
        return false;
    }
}

/// Answers with nothing (not 32 bytes): refused as an oracle at deployment.
contract NotOracle {
    fallback() external {}
}

/// Reverts transfers to one blocked address, like USDC's blocklist.
contract BlocklistToken is MockToken {
    mapping(address => bool) public blockedTo;

    constructor() MockToken("Block", "BLK", 6) {}

    function setBlocked(address who, bool b) external {
        blockedTo[who] = b;
    }

    function _move(address from, address to, uint256 value) internal override {
        require(!blockedTo[to], "blocked");
        super._move(from, to, value);
    }
}

/// Accepts ETH, but only with more gas than the escrow's direct payment gives (several fresh
/// storage writes), and has no way to call withdrawNativeCredit.
contract GasHungryReceiver {
    uint256[] private _writes;

    receive() external payable {
        for (uint256 i; i < 5; ++i) _writes.push(i);
    }
}

/// Answers every payment with as much return data as its gas allows (a "return bomb").
contract ReturnBombReceiver {
    receive() external payable {
        assembly {
            return(0, 24000)
        }
    }
}
