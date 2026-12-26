// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Adversarial helpers for the escrow audit. Compiled in memory by audit/escrow/lib.mjs; never
// deployed anywhere else.

interface IEscrowA {
    function lock(address token, address recipient, uint256 amount, bytes32 hashLock, uint64 expiry) external payable returns (bytes32);
    function claim(bytes32 lockId, bytes32 secret) external;
    function refund(bytes32 lockId) external;
    function withdrawNativeCredit(address to) external;
}

/// Plain ERC-20 base with virtual hooks.
contract AToken {
    uint8 public immutable decimals;
    uint256 public totalSupply;
    mapping(address => uint256) internal _bal;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(uint8 d) {
        decimals = d;
    }

    function balanceOf(address a) public view virtual returns (uint256) {
        return _bal[a];
    }

    function mint(address to, uint256 v) external virtual {
        totalSupply += v;
        _bal[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        _move(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        require(a >= v, "allowance");
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        _move(f, to, v);
        return true;
    }

    function _move(address f, address to, uint256 v) internal virtual {
        require(_bal[f] >= v, "balance");
        _bal[f] -= v;
        _bal[to] += v;
        emit Transfer(f, to, v);
    }
}

/// A token whose issuer can switch on a fee on transfer at any time (as USDT can: basisPointsRate).
/// The fee is withheld from what the receiver gets; the payer is debited the full value.
contract FeeSwitchToken is AToken {
    uint256 public feeBps;

    constructor() AToken(6) {}

    function setFee(uint256 bps) external {
        feeBps = bps;
    }

    function _move(address f, address to, uint256 v) internal override {
        require(_bal[f] >= v, "balance");
        uint256 fee = (v * feeBps) / 10_000;
        _bal[f] -= v;
        _bal[to] += v - fee;
        totalSupply -= fee;
        emit Transfer(f, to, v - fee);
    }
}

/// Share-based rebasing token (stETH / aToken style). The index can go down (slashing, negative rebase).
contract RebasingToken is AToken {
    uint256 public index = 1e18;

    constructor() AToken(18) {}

    function setIndex(uint256 i) external {
        index = i;
    }

    function balanceOf(address a) public view override returns (uint256) {
        return (_bal[a] * index) / 1e18;
    }

    function mint(address to, uint256 v) external override {
        _bal[to] += (v * 1e18) / index;
    }

    function _move(address f, address to, uint256 v) internal override {
        uint256 shares = (v * 1e18) / index;
        require(_bal[f] >= shares, "balance");
        _bal[f] -= shares;
        _bal[to] += shares;
        emit Transfer(f, to, v);
    }
}

/// A token that calls a hook contract on every transfer (ERC-777 / ERC-1363 style), so the hook can
/// try to re-enter the escrow in the middle of lock, claim and refund.
contract HookToken is AToken {
    address public hook;

    constructor() AToken(18) {}

    function setHook(address h) external {
        hook = h;
    }

    function _move(address f, address to, uint256 v) internal override {
        super._move(f, to, v);
        if (hook != address(0)) {
            (bool ok, ) = hook.call(abi.encodeWithSignature("onTokenTransfer()"));
            ok;
        }
    }
}

/// Attacker contract. As a recipient or sender of native coin, and as the hook of HookToken, it
/// tries to re-enter every mutating escrow function and counts any attempt that succeeds.
contract Reenterer {
    IEscrowA public escrow;
    bytes32 public lockId;
    bytes32 public secret;
    address public token;
    uint256 public successes;
    uint256 public attempts;

    function arm(IEscrowA e, bytes32 id, bytes32 s, address t) external {
        escrow = e;
        lockId = id;
        secret = s;
        token = t;
    }

    function _attack() internal {
        if (address(escrow) == address(0)) return;
        attempts++;
        (bool a, ) = address(escrow).call(abi.encodeCall(IEscrowA.claim, (lockId, secret)));
        (bool b, ) = address(escrow).call(abi.encodeCall(IEscrowA.refund, (lockId)));
        (bool c, ) = address(escrow).call(abi.encodeCall(IEscrowA.withdrawNativeCredit, (address(this))));
        if (a) successes++;
        if (b) successes++;
        if (c) successes++;
    }

    function onTokenTransfer() external {
        _attack();
    }

    function lockNative(bytes32 hashLock, address recipient, uint64 expiry) external payable returns (bytes32) {
        return escrow.lock{value: msg.value}(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, recipient, msg.value, hashLock, expiry);
    }

    function withdraw(address to) external {
        escrow.withdrawNativeCredit(to);
    }

    receive() external payable {
        _attack();
    }
}

/// A contract that accepts ETH but needs more than 50 000 gas to do so (it books every payment in
/// fresh storage, like a payment splitter or a deposit contract that records receipts), and that
/// has no way to make arbitrary calls: it can never call withdrawNativeCredit.
contract HeavyReceiver {
    uint256 public count;
    mapping(uint256 => uint256) public amountOf;
    mapping(uint256 => address) public fromOf;
    mapping(uint256 => uint256) public timeOf;

    receive() external payable {
        uint256 n = ++count;
        amountOf[n] = msg.value;
        fromOf[n] = msg.sender;
        timeOf[n] = block.timestamp;
    }
}

/// Returns a large blob from receive(): Solidity's `(bool ok, ) = to.call(...)` still copies it.
contract ReturnBomb {
    receive() external payable {
        assembly {
            return(0, 120000)
        }
    }
}

/// Oracle that answers 32 bytes that are not a valid bool.
contract GarbageOracle {
    uint256 public answer;

    function setAnswer(uint256 a) external {
        answer = a;
    }

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(answer);
    }
}

/// One-call view of everything the fuzz test compares after each step.
contract Probe {
    struct L {
        address sender;
        address recipient;
        address token;
        uint64 expiry;
        uint8 state;
        uint256 amount;
        bytes32 hashLock;
    }

    address constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    function snapshot(address escrow, address[] calldata tokens, address[] calldata accounts, bytes32[] calldata ids)
        external
        view
        returns (uint256[] memory bals, uint256[] memory credits, L[] memory locks, bytes32[] memory secrets)
    {
        bals = new uint256[](tokens.length * accounts.length);
        for (uint256 t; t < tokens.length; ++t) {
            for (uint256 a; a < accounts.length; ++a) {
                bals[t * accounts.length + a] = tokens[t] == NATIVE ? accounts[a].balance : AToken(tokens[t]).balanceOf(accounts[a]);
            }
        }
        credits = new uint256[](accounts.length);
        for (uint256 a; a < accounts.length; ++a) {
            (, bytes memory d) = escrow.staticcall(abi.encodeWithSignature("nativeCredit(address)", accounts[a]));
            credits[a] = abi.decode(d, (uint256));
        }
        locks = new L[](ids.length);
        secrets = new bytes32[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            (, bytes memory d) = escrow.staticcall(abi.encodeWithSignature("getLock(bytes32)", ids[i]));
            locks[i] = abi.decode(d, (L));
            (, bytes memory s) = escrow.staticcall(abi.encodeWithSignature("secretOf(bytes32)", ids[i]));
            secrets[i] = abi.decode(s, (bytes32));
        }
    }
}
