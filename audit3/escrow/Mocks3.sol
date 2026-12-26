// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Adversarial helpers for the third escrow review. Compiled in memory by audit3/escrow/lib.mjs with
// the project's pinned solc; never deployed anywhere else.

interface IEscrow3 {
    function lock(address token, address recipient, uint256 amount, bytes32 hashLock, uint64 expiry) external payable returns (bytes32);
    function claim(bytes32 lockId, bytes32 secret) external;
    function claimTo(bytes32 lockId, bytes32 secret, address to) external;
    function refund(bytes32 lockId) external;
    function refundTo(bytes32 lockId, address to) external;
    function withdrawNativeCredit(address to) external;
    function pushNativeCredit(address account) external;
}

// ------------------------------------------------------------------ tokens

/// Plain ERC-20 base with virtual hooks; any decimals (0 and 36 are used).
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

    function approve(address s, uint256 v) external virtual returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external virtual returns (bool) {
        _move(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external virtual returns (bool) {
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

/// USDC-like: pausable, and a blocklist checked on the caller, the source and the destination.
contract UsdcLike is AToken {
    bool public paused;
    mapping(address => bool) public blocked;

    constructor() AToken(6) {}

    function setPaused(bool p) external {
        paused = p;
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function _move(address f, address to, uint256 v) internal override {
        require(!paused, "paused");
        require(!blocked[msg.sender] && !blocked[f] && !blocked[to], "blocked");
        super._move(f, to, v);
    }
}

/// Fee switch the issuer can turn on at any time (USDT basisPointsRate).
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

/// Share-based rebasing token; the index can go up or down.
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

/// Calls a hook on every transfer (ERC-777 / ERC-1363 style): tokensToSend on the source and
/// tokensReceived on the destination are both modelled by one hook address.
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

/// One token whose behaviour the "issuer" switches at any time, standing in for an upgradeable
/// token whose implementation changes while locks are open.
/// mode 0 normal; 1 transfer returns true and moves nothing; 2 returns nothing and moves nothing;
/// 3 returns false; 4 reverts; 5 returns the word 2 (not a bool); 6 returns 64 bytes (true, junk);
/// 7 reverts on a zero amount (otherwise normal).
contract ModeToken is AToken {
    uint256 public mode;

    constructor() AToken(18) {}

    function setMode(uint256 m) external {
        mode = m;
    }

    function transfer(address to, uint256 v) external override returns (bool) {
        return _go(msg.sender, to, v);
    }

    function transferFrom(address f, address to, uint256 v) external override returns (bool) {
        uint256 a = allowance[f][msg.sender];
        require(a >= v, "allowance");
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        return _go(f, to, v);
    }

    function _go(address f, address to, uint256 v) internal returns (bool) {
        uint256 m = mode;
        if (m == 1) return true;
        if (m == 2) assembly { return(0, 0) }
        if (m == 3) return false;
        if (m == 4) revert("off");
        if (m == 5) assembly { mstore(0, 2) return(0, 32) }
        if (m == 7) require(v != 0, "zero");
        _move(f, to, v);
        if (m == 6) assembly { mstore(0, 1) mstore(32, 0xdead) return(0, 64) }
        return true;
    }
}

/// A minimal EIP-1967-style proxy. Pointing it at an address without code makes every call
/// "succeed" with empty return data (delegatecall into nothing).
contract MiniProxy {
    bytes32 private constant IMPL = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    constructor(address impl) {
        assembly { sstore(IMPL, impl) }
    }

    function upgradeTo(address impl) external {
        assembly { sstore(IMPL, impl) }
    }

    fallback() external payable {
        assembly {
            let impl := sload(IMPL)
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}

/// Implementation for MiniProxy (plain balances in ordinary slots, away from the EIP-1967 slot).
contract ProxyTokenImpl {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        require(balanceOf[msg.sender] >= v, "balance");
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        require(allowance[f][msg.sender] >= v && balanceOf[f] >= v, "denied");
        allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        return true;
    }
}

/// Every transfer also moves `skim` units from the destination back to the source (a token that
/// lowers the receiver's balance while paying it): the escrow's balance-delta check in lock() then
/// underflows instead of reporting UnexpectedTokenAmount.
contract SkimToken is AToken {
    uint256 public skim;

    constructor() AToken(18) {}

    function setSkim(uint256 s) external {
        skim = s;
    }

    function _move(address f, address to, uint256 v) internal override {
        super._move(f, to, v);
        uint256 k = skim;
        if (k != 0 && _bal[to] >= v + k) {
            _bal[to] -= v + k;
            _bal[f] += k;
            _bal[to] += v;
        }
    }
}

// ------------------------------------------------------------------ hostile parties and payees

/// Attacker / party contract. As a payee (native coin, full or 50k gas) and as the hook of
/// HookToken it tries to re-enter every mutating escrow function and counts any that succeeds.
/// It can also act as a lock's sender or recipient and call lock / claimTo / refundTo / withdraw.
/// With rejectEth set it refuses every plain ETH transfer (but can still make calls).
contract Party {
    IEscrow3 public escrow;
    bytes32 public lockId;
    bytes32 public secret;
    bool public rejectEth;
    uint256 public successes;
    uint256 public attempts;

    function arm(IEscrow3 e, bytes32 id, bytes32 s) external {
        escrow = e;
        lockId = id;
        secret = s;
    }

    function setRejectEth(bool r) external {
        rejectEth = r;
    }

    function _attack() internal {
        if (address(escrow) == address(0)) return;
        attempts++;
        address me = address(this);
        bool a;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.claim, (lockId, secret)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.claimTo, (lockId, secret, me)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.refund, (lockId)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.refundTo, (lockId, me)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.withdrawNativeCredit, (me)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.pushNativeCredit, (me)));
        if (a) successes++;
        (a, ) = address(escrow).call(abi.encodeCall(IEscrow3.lock, (0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE, tx.origin, 0, secret, 0)));
        if (a) successes++;
    }

    function onTokenTransfer() external {
        _attack();
    }

    function doLock(address token, address recipient, uint256 amount, bytes32 hashLock, uint64 expiry) external payable returns (bytes32) {
        return escrow.lock{value: msg.value}(token, recipient, amount, hashLock, expiry);
    }

    function doClaim(bytes32 id, bytes32 s) external {
        escrow.claim(id, s);
    }

    function doClaimTo(bytes32 id, bytes32 s, address to) external {
        escrow.claimTo(id, s, to);
    }

    function doRefundTo(bytes32 id, address to) external {
        escrow.refundTo(id, to);
    }

    function doWithdraw(address to) external {
        escrow.withdrawNativeCredit(to);
    }

    function doPush(address account) external {
        escrow.pushNativeCredit(account);
    }

    function approve(address token, address spender) external {
        AToken(token).approve(spender, type(uint256).max);
    }

    receive() external payable {
        if (rejectEth) revert("no ETH");
        _attack();
    }
}

/// Accepts ETH only with more than 50 000 gas (books each payment in fresh storage); no calls.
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

/// Returns a large blob from receive().
contract ReturnBomb {
    receive() external payable {
        assembly {
            return(0, 120000)
        }
    }
}

/// Self-destructs on every ETH payment, sending its whole balance to `beneficiary` (post-Cancun:
/// the code stays, the balance moves). With the escrow as beneficiary it forces ETH into it.
contract SelfDestructPayee {
    address payable public immutable beneficiary;

    constructor(address payable b) {
        beneficiary = b;
    }

    receive() external payable {
        selfdestruct(beneficiary);
    }
}

/// A forwarding contract: everything it receives goes on to `vault`. It needs more than 50 000 gas
/// per payment (it books the payment), so the escrow credits it, and it has no function that could
/// call withdrawNativeCredit: it relies on pushNativeCredit. Like many forwarders it does not
/// revert when the onward call fails: it logs the failure and keeps the amount, and it has no
/// function to send it on later.
contract Forwarder {
    address payable public immutable vault;
    uint256 public received;
    mapping(uint256 => uint256) public log;

    event ForwardFailed(uint256 amount);

    constructor(address payable v) {
        vault = v;
    }

    function stranded() external view returns (uint256) {
        return address(this).balance;
    }

    receive() external payable {
        received += msg.value;
        log[received] = block.timestamp;
        (bool ok, ) = vault.call{value: msg.value}("");
        if (!ok) emit ForwardFailed(msg.value);
    }
}

/// A vault that does real work when it receives (books each deposit into eight fresh slots).
contract Vault {
    uint256 public n;
    mapping(uint256 => uint256[8]) public rec;

    receive() external payable {
        uint256 k = ++n;
        for (uint256 i; i < 8; ++i) rec[k][i] = msg.value + i + 1;
    }
}

/// Oracle answering any 32-byte word.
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
